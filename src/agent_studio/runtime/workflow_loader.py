from pathlib import Path

import yaml
from pydantic import ValidationError

from agent_studio.contracts.canonical_workflow import CanonicalWorkflowSpec, WorkflowDefinition
from agent_studio.contracts.workflow import WorkflowSpec
from agent_studio.core.exceptions import WorkflowSpecError


class _CanonicalYamlLoader(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        mapping = {}
        for key_node, value_node in node.value:
            key = self.construct_object(key_node, deep=deep)
            if not isinstance(key, str) or key in mapping:
                raise WorkflowSpecError("Canonical YAML contains a duplicate or non-string key")
            mapping[key] = self.construct_object(value_node, deep=deep)
        return mapping


def load_workflow(path: Path) -> WorkflowDefinition:
    """Load the canonical or legacy wire format without rewriting either definition."""
    try:
        source = Path(path).read_text(encoding="utf-8-sig")
        data = yaml.safe_load(source)
        if (
            isinstance(data, dict)
            and {"agent", "schema_version", "trigger", "outputs"} & data.keys()
        ):
            # Reparse with the handoff's stricter mapping rules for canonical files.
            return CanonicalWorkflowSpec.model_validate(
                yaml.load(source, Loader=_CanonicalYamlLoader)
            )
        return WorkflowSpec.model_validate(data)
    except (yaml.YAMLError, ValidationError, OSError) as exc:
        raise WorkflowSpecError(f"Invalid workflow {path}: {exc}") from exc
