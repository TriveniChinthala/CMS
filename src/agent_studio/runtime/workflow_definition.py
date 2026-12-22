from typing import Any

from pydantic import TypeAdapter, ValidationError

from agent_studio.contracts.canonical_workflow import (
    CONTROL_STEP_TYPES,
    CanonicalStepSpec,
    CanonicalWorkflowSpec,
    WorkflowDefinition,
)
from agent_studio.contracts.document import DocumentRef, NormalizedDocument
from agent_studio.contracts.section import Section, SectionTaxonomy
from agent_studio.core.exceptions import ToolNotFoundError, WorkflowSpecError
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_references import ReferencePath, condition_paths, reference_path

_INPUT_TYPES = {
    "DocumentRef": DocumentRef,
    "NormalizedDocument": NormalizedDocument,
    "SectionTaxonomy": SectionTaxonomy,
    "list[Section]": list[Section],
    "list[str]": list[str],
    "str": str,
    "bool": bool,
    "int": int,
    "float": float,
}
_CANONICAL_INPUT_TYPES = {
    **_INPUT_TYPES,
    "pdf": DocumentRef,
    "string": str,
    "boolean": bool,
    "integer": int,
    "number": float,
    "object": dict[str, Any],
    "array": list[Any],
}


def workflow_input_schemas() -> dict[str, dict]:
    return {
        name: TypeAdapter(annotation).json_schema() for name, annotation in _INPUT_TYPES.items()
    }


def validate_workflow_inputs(spec: WorkflowDefinition, inputs: dict[str, Any]) -> dict[str, Any]:
    missing = sorted(spec.inputs.keys() - inputs.keys())
    unknown = sorted(inputs.keys() - spec.inputs.keys())
    if missing or unknown:
        raise WorkflowSpecError(f"Workflow inputs: missing={missing}, unknown={unknown}")

    types = _CANONICAL_INPUT_TYPES if isinstance(spec, CanonicalWorkflowSpec) else _INPUT_TYPES
    validated = {}
    for name, type_name in spec.inputs.items():
        input_type = types.get(type_name)
        if input_type is None:
            raise WorkflowSpecError(f"Unknown workflow input type '{type_name}' for '{name}'")
        adapter = TypeAdapter(input_type)
        try:
            value = adapter.validate_python(inputs[name])
        except ValidationError as exc:
            raise WorkflowSpecError(f"Workflow input '{name}' must match {type_name}") from exc
        validated[name] = adapter.dump_python(value, mode="json")
    return validated


def validate_workflow_tools(spec: WorkflowDefinition, registry: ToolRegistry) -> None:
    def check_tool_step(step: Any) -> None:
        if isinstance(step, CanonicalStepSpec) and step.tool in CONTROL_STEP_TYPES:
            if step.tool == "for_each":
                for child in step.steps or ():
                    if child.tool == "database_writer":
                        raise WorkflowSpecError("Database Writer must be a top-level step")
                    check_tool_step(child)
            return
        try:
            tool = registry.get(step.tool, step.version)
        except ToolNotFoundError as exc:
            raise WorkflowSpecError(f"Step '{step.id}': {exc.args[0]}") from exc

        if isinstance(step.inputs, str):
            return  # A canonical binding supplies the entire validated input object.
        fields = tool.input_type().model_fields
        required = {name for name, field in fields.items() if field.is_required()}
        missing = sorted(required - step.inputs.keys())
        unknown = sorted(step.inputs.keys() - fields.keys())
        if missing or unknown:
            raise WorkflowSpecError(
                f"Step '{step.id}' inputs: missing={missing}, unknown={unknown}"
            )

    for step in spec.steps:
        check_tool_step(step)


def _schema_options(schema: dict, definitions: dict) -> list[dict]:
    if "$ref" in schema:
        return _schema_options(definitions[schema["$ref"].rsplit("/", 1)[-1]], definitions)
    if "anyOf" in schema:
        return [item for option in schema["anyOf"] for item in _schema_options(option, definitions)]
    return [schema]


def _path_schema(
    path: ReferencePath,
    inputs: dict,
    outputs: dict,
    *,
    canonical: bool,
    allow_item: bool = False,
) -> list[dict]:
    scope, *rest = path
    if allow_item and scope in ("item", "item_index"):
        return [{}]  # Dynamic per-item element validated at execution.
    if not rest:
        raise WorkflowSpecError(f"Unknown input or forward workflow reference '{scope}'")
    name, *fields = rest
    root = (inputs if scope == "input" else outputs).get(name)
    if root is None:
        raise WorkflowSpecError(f"Unknown input or forward workflow reference '{name}'")
    if scope == "steps":
        fields = fields[1:]  # Reference parsing requires the 'output' segment.
    definitions = root.get("$defs", {})
    nodes = _schema_options(root, definitions)
    for field in fields:
        children = []
        for node in nodes:
            if isinstance(field, str) and field in node.get("properties", {}):
                children.append(node["properties"][field])
            elif canonical and isinstance(field, int) and node.get("type") == "array":
                prefix = node.get("prefixItems", [])
                if field < len(prefix):
                    children.append(prefix[field])
                elif isinstance(items := node.get("items"), dict):
                    children.append(items)
            elif canonical and isinstance(field, str) and node.get("type") == "object":
                additional = node.get("additionalProperties", True)
                if additional is not False:
                    children.append(additional if isinstance(additional, dict) else {})
            elif canonical and not node:  # Open JSON shape, validated at execution.
                children.append({})
        nodes = [option for child in children for option in _schema_options(child, definitions)]
        if not nodes:
            target = ".".join(map(str, path))
            raise WorkflowSpecError(f"Reference '{target}' has no such field")
    return nodes


def _binding_schema(
    value: str, inputs: dict, outputs: dict, *, canonical: bool, allow_item: bool = False
) -> list[dict]:
    return _path_schema(
        reference_path(value, canonical=canonical, allow_item=allow_item),
        inputs,
        outputs,
        canonical=canonical,
        allow_item=allow_item,
    )


def _walk_bindings(
    value: Any, inputs: dict, outputs: dict, *, canonical: bool, allow_item: bool = False
) -> bool:
    if isinstance(value, dict):
        return any(
            [
                _walk_bindings(item, inputs, outputs, canonical=canonical, allow_item=allow_item)
                for item in value.values()
            ]
        )
    if isinstance(value, list):
        return any(
            [
                _walk_bindings(item, inputs, outputs, canonical=canonical, allow_item=allow_item)
                for item in value
            ]
        )
    if isinstance(value, str):
        if "${" in value:
            _binding_schema(value, inputs, outputs, canonical=canonical, allow_item=allow_item)
            return True
    return False


def _compatible(source: dict, target: dict) -> bool:
    types = source.get("type"), target.get("type")
    if types == ("object", "object"):
        if "properties" not in source and "additionalProperties" in source:
            return source["additionalProperties"] is not False
        return set(target.get("required", [])) <= source.get("properties", {}).keys()
    return None in types or types[0] == types[1] or types == ("integer", "number")


def _container_matches(value: Any, schema: dict, definitions: dict) -> bool:
    if not isinstance(value, (dict, list)):
        return True
    expected = "object" if isinstance(value, dict) else "array"
    for option in _schema_options(schema, definitions):
        kind = option.get("type")
        if kind is None:
            return True  # Defer shapes that the schema does not describe to the executor.
        if kind != expected:
            continue
        if isinstance(value, dict):
            properties = option.get("properties", {})
            extra = option.get("additionalProperties")
            fallback = extra if isinstance(extra, dict) else {}
            if all(
                _container_matches(item, properties.get(key, fallback), definitions)
                for key, item in value.items()
            ):
                return True
        else:
            items = option.get("items")
            if not isinstance(items, dict) or all(
                _container_matches(item, items, definitions) for item in value
            ):
                return True
    return False


def _validate_tool_step(
    step: Any,
    registry: ToolRegistry,
    inputs: dict,
    outputs: dict,
    *,
    canonical: bool,
    allow_item: bool = False,
) -> dict:
    tool = registry.get(step.tool, step.version)
    try:
        config = tool.config_type()
        if config is not None:
            try:
                config.model_validate(step.config)
            except ValidationError as exc:
                raise WorkflowSpecError(f"Configuration is invalid for {step.tool}") from exc
        elif step.config:
            raise WorkflowSpecError(f"{step.tool} has no configurable options")
        if isinstance(step.when, str):
            if canonical:
                for path in condition_paths(step.when, allow_item=allow_item):
                    _path_schema(path, inputs, outputs, canonical=True, allow_item=allow_item)
            else:
                options = _binding_schema(step.when, inputs, outputs, canonical=False)
                if any(option.get("type") != "boolean" for option in options):
                    raise WorkflowSpecError("'when' must reference a boolean")

        if isinstance(step.inputs, str):
            source = _binding_schema(
                step.inputs, inputs, outputs, canonical=canonical, allow_item=allow_item
            )
            target = tool.input_type().model_json_schema()
            if not all(_compatible(option, target) for option in source):
                raise WorkflowSpecError("Whole input reference has an incompatible type")
        for name, value in step.inputs.items() if isinstance(step.inputs, dict) else ():
            annotation = tool.input_type().model_fields[name].rebuild_annotation()
            adapter = TypeAdapter(annotation)
            try:
                has_bindings = _walk_bindings(
                    value, inputs, outputs, canonical=canonical, allow_item=allow_item
                )
                if not has_bindings:
                    adapter.validate_python(value)
                else:
                    schema = adapter.json_schema()
                    definitions = schema.get("$defs", {})
                    if isinstance(value, str):
                        source = _binding_schema(
                            value, inputs, outputs, canonical=canonical, allow_item=allow_item
                        )
                        target = _schema_options(schema, definitions)
                        if not all(any(_compatible(a, b) for b in target) for a in source):
                            raise WorkflowSpecError("Reference has an incompatible type")
                    elif not _container_matches(value, schema, definitions):
                        raise WorkflowSpecError("Binding has an incompatible container shape")
            except (ValidationError, WorkflowSpecError) as exc:
                reason = "invalid literal value" if isinstance(exc, ValidationError) else str(exc)
                raise WorkflowSpecError(f"Input '{name}': {reason}") from exc
    except WorkflowSpecError as exc:
        raise WorkflowSpecError(f"Step '{step.id}': {exc}") from exc
    return tool.output_type().model_json_schema(mode="serialization")


def validate_workflow_definition(spec: WorkflowDefinition, registry: ToolRegistry) -> None:
    validate_workflow_tools(spec, registry)
    canonical = isinstance(spec, CanonicalWorkflowSpec)
    types = _CANONICAL_INPUT_TYPES if canonical else _INPUT_TYPES
    for name, type_name in spec.inputs.items():
        if type_name not in types:
            raise WorkflowSpecError(f"Unknown workflow input type '{type_name}' for '{name}'")
    inputs = {
        name: TypeAdapter(types[type_name]).json_schema() for name, type_name in spec.inputs.items()
    }
    outputs: dict[str, dict] = {}

    for step in spec.steps:
        if isinstance(step, CanonicalStepSpec) and step.tool == "for_each":
            try:
                if isinstance(step.when, str):
                    for path in condition_paths(step.when):
                        _path_schema(path, inputs, outputs, canonical=True)
                source = _binding_schema(step.for_each or "", inputs, outputs, canonical=True)
                if not all(opt.get("type") in (None, "array") for opt in source):
                    raise WorkflowSpecError("'for_each' must reference an array")
                inner_outputs = dict(outputs)
                for child in step.steps or ():
                    inner_outputs[child.id] = _validate_tool_step(
                        child, registry, inputs, inner_outputs, canonical=True, allow_item=True
                    )
                _walk_bindings(step.output, inputs, inner_outputs, canonical=True, allow_item=True)
            except WorkflowSpecError as exc:
                raise WorkflowSpecError(f"Step '{step.id}': {exc}") from exc
            outputs[step.id] = {
                "type": "object",
                "properties": {
                    "items": {"type": "array"},
                    "failed_items": {"type": "array"},
                    "incomplete_items": {"type": "array"},
                    "truncated_items": {"type": "array"},
                    "unsafe_items": {"type": "array"},
                    "count": {"type": "integer"},
                    "source_count": {"type": "integer"},
                    "partial": {"type": "boolean"},
                    "complete": {"type": "boolean"},
                    "safe": {"type": "boolean"},
                    "eligibility_blocked": {"type": "boolean"},
                    "empty": {"type": "boolean"},
                },
            }
            continue
        if isinstance(step, CanonicalStepSpec) and step.tool == "collect":
            try:
                if isinstance(step.when, str):
                    for path in condition_paths(step.when):
                        _path_schema(path, inputs, outputs, canonical=True)
                if not isinstance(step.inputs, dict) or "from" not in step.inputs:
                    raise WorkflowSpecError("collect step requires input.from array reference")
                _walk_bindings(step.inputs["from"], inputs, outputs, canonical=True)
            except WorkflowSpecError as exc:
                raise WorkflowSpecError(f"Step '{step.id}': {exc}") from exc
            outputs[step.id] = {
                "type": "object",
                "properties": {
                    "items": {"type": "array"},
                    "count": {"type": "integer"},
                    "source_count": {"type": "integer"},
                    "empty": {"type": "boolean"},
                },
            }
            continue
        outputs[step.id] = _validate_tool_step(
            step, registry, inputs, outputs, canonical=canonical
        )

    if canonical and isinstance(spec.output, str):
        _binding_schema(spec.output, inputs, outputs, canonical=True)
    else:
        _walk_bindings(spec.output, inputs, outputs, canonical=canonical)
