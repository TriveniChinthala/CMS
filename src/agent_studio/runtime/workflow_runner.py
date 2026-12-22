import json
from collections.abc import Awaitable, Callable, Mapping
from copy import deepcopy
from dataclasses import replace
from typing import Any

from agent_studio.contracts.canonical_workflow import (
    CONTROL_STEP_TYPES,
    FOR_EACH_MAX_ITEMS,
    CanonicalStepSpec,
    CanonicalWorkflowSpec,
    WorkflowDefinition,
    WorkflowStep,
)
from agent_studio.contracts.workflow import StepOutput, StepSpec, WorkflowSuspended
from agent_studio.core.exceptions import (
    RetryableError,
    RetryableWorkflowError,
    ToolError,
    ToolTimeoutError,
    WorkflowExecutionError,
    WorkflowSpecError,
)
from agent_studio.runtime.executor import execute_tool, validate_tool_output
from agent_studio.runtime.registry import ToolRegistry
from agent_studio.runtime.workflow_definition import (
    validate_workflow_definition,
    validate_workflow_inputs,
)
from agent_studio.runtime.workflow_definition import (
    validate_workflow_tools as validate_workflow_tools,
)
from agent_studio.runtime.workflow_definition import (
    workflow_input_schemas as workflow_input_schemas,
)
from agent_studio.runtime.workflow_references import (
    evaluate_condition,
    reference_path,
    resolve_path,
)
from agent_studio.tools.base import ToolContext
from agent_studio.tools.catalog.human_approval.models import HumanApprovalOutput
from agent_studio.tools.catalog.human_approval.tool import HUMAN_APPROVAL


def _resolve(
    value: Any, state: dict[str, Any], *, canonical: bool, allow_item: bool = False
) -> Any:
    if isinstance(value, dict):
        return {
            key: _resolve(item, state, canonical=canonical, allow_item=allow_item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [
            _resolve(item, state, canonical=canonical, allow_item=allow_item) for item in value
        ]
    if not isinstance(value, str) or "${" not in value:
        return value

    return resolve_path(reference_path(value, canonical=canonical, allow_item=allow_item), state)


def _should_run(step: WorkflowStep, state: dict[str, Any], *, allow_item: bool = False) -> bool:
    if step.when is None:
        return True
    if isinstance(step, CanonicalStepSpec) and isinstance(step.when, str):
        return evaluate_condition(
            step.when, lambda path: resolve_path(path, state), allow_item=allow_item
        )
    value = _resolve(step.when, state, canonical=False, allow_item=allow_item)
    if not isinstance(value, bool):
        raise WorkflowSpecError("'when' must be a boolean or a reference to a boolean")
    return value


async def _execute_step(
    step: WorkflowStep, registry: ToolRegistry, inputs: dict, context: ToolContext
):
    if isinstance(step, StepSpec):
        config = {**context.config, **step.config}
        max_attempts = step.retry.max_attempts
    else:
        config = step.config
        max_attempts = 1
    llm = context.llm_for_step(step.id) if context.llm_for_step is not None else context.llm
    step_context = replace(context, step_id=step.id, config=deepcopy(config), llm=llm)
    for attempt in range(1, max_attempts + 1):
        await step_context.check_cancellation()
        try:
            return await execute_tool(registry, step.tool, step.version, inputs, step_context)
        except ToolTimeoutError as exc:
            if attempt == max_attempts:
                raise RetryableWorkflowError(
                    f"Step '{step.id}' timed out after {attempt} attempts"
                ) from exc
        except RetryableError:
            raise
        except ToolError as exc:
            if exc.retryable:
                raise RetryableWorkflowError(
                    f"Step '{step.id}' reported a transient failure"
                ) from exc
            raise WorkflowExecutionError(f"Step '{step.id}' failed: {type(exc).__name__}") from exc


def _restore_checkpoints(
    spec: WorkflowDefinition,
    registry: ToolRegistry,
    state: dict[str, Any],
    checkpoints: Mapping[str, StepOutput],
) -> None:
    if checkpoints.keys() - {step.id for step in spec.steps}:
        raise WorkflowSpecError("Checkpoint contains an unknown step identifier")

    for step in spec.steps[: len(checkpoints)]:
        if step.id not in checkpoints:
            raise WorkflowSpecError(f"Step '{step.id}' is missing from checkpoint prefix")
        output = checkpoints[step.id]
        try:
            should_run = _should_run(step, state)
        except WorkflowSpecError as exc:
            raise WorkflowSpecError(
                f"Step '{step.id}' checkpoint condition is invalid: {exc}"
            ) from None
        if not should_run:
            if output is not None:
                raise WorkflowSpecError(f"Step '{step.id}' checkpoint expected a skip marker")
            continue
        if output is None:
            raise WorkflowSpecError(f"Step '{step.id}' checkpoint has an unexpected skip marker")
        if not isinstance(output, dict):
            raise WorkflowSpecError(f"Step '{step.id}' checkpoint has invalid output")

        if isinstance(step, CanonicalStepSpec) and step.tool in CONTROL_STEP_TYPES:
            state["steps"][step.id] = {"output": output}
            continue
        tool = registry.get(step.tool, step.version)
        computed = tool.output_type().model_computed_fields
        fields = {key: value for key, value in output.items() if key not in computed}
        try:
            result = validate_tool_output(tool, fields, from_checkpoint=True).model_dump(
                mode="json"
            )
            for key in computed.keys() & output.keys():
                if json.dumps(output[key], sort_keys=True) != json.dumps(
                    result[key], sort_keys=True
                ):
                    raise WorkflowSpecError(
                        f"Step '{step.id}' checkpoint has an invalid computed field"
                    )
        except (TypeError, ValueError):
            # Pydantic errors may include checkpoint values, including document text.
            raise WorkflowSpecError(f"Step '{step.id}' checkpoint has invalid output") from None
        state["steps"][step.id] = {"output": result}


async def run_workflow(
    spec: WorkflowDefinition,
    registry: ToolRegistry,
    inputs: dict[str, Any],
    context: ToolContext,
    *,
    checkpoints: Mapping[str, StepOutput] | None = None,
    save_checkpoint: Callable[[str, StepOutput], Awaitable[None]] | None = None,
    suspend_approval: Callable[[str, HumanApprovalOutput], Awaitable[None]] | None = None,
) -> Any:
    validate_workflow_definition(spec, registry)
    return await _run_validated_workflow(
        spec,
        registry,
        inputs,
        context,
        checkpoints=checkpoints,
        save_checkpoint=save_checkpoint,
        suspend_approval=suspend_approval,
    )


async def _run_for_each(
    step: CanonicalStepSpec,
    registry: ToolRegistry,
    state: dict[str, Any],
    context: ToolContext,
    *,
    item_checkpoints: Mapping[str, Any] | None = None,
    save_item_checkpoint: Callable[[str, int, Any], Awaitable[None]] | None = None,
) -> dict[str, Any]:
    raw_items = _resolve(step.for_each, state, canonical=True)
    if not isinstance(raw_items, list):
        raise WorkflowSpecError(f"Step '{step.id}': 'for_each' must resolve to an array")
    if len(raw_items) > FOR_EACH_MAX_ITEMS:
        raise WorkflowSpecError(
            f"Step '{step.id}': 'for_each' exceeds bound of {FOR_EACH_MAX_ITEMS} items"
        )
    if not raw_items:
        return {
            "items": [],
            "failed_items": [],
            "incomplete_items": [],
            "truncated_items": [],
            "unsafe_items": [],
            "count": 0,
            "source_count": 0,
            "partial": False,
            "complete": True,
            "safe": True,
            "eligibility_blocked": False,
            "empty": True,
        }
    items_out: list[Any] = []
    failed_items: list[dict[str, Any]] = []
    incomplete_items: list[int] = []
    truncated_items: list[int] = []
    unsafe_items: list[int] = []
    saved = item_checkpoints or {}
    for index, item in enumerate(raw_items):
        await context.check_cancellation()
        ck_key = str(index)
        if ck_key in saved:
            cached = saved[ck_key]
            if isinstance(cached, dict) and cached.get("_failed"):
                failed_items.append(cached["error"])
            else:
                items_out.append(cached)
            continue
        inner_steps: dict[str, Any] = dict(state["steps"])
        item_state = {
            "input": state["input"],
            "steps": inner_steps,
            "item": item,
            "item_index": index,
        }
        try:
            for child in step.steps or ():
                await context.check_cancellation()
                if not _should_run(child, item_state, allow_item=True):
                    continue
                child_inputs = _resolve(child.inputs, item_state, canonical=True, allow_item=True)
                if not isinstance(child_inputs, dict):
                    raise WorkflowSpecError(f"Step '{child.id}' inputs must resolve to an object")
                item_ctx = replace(context, step_id=child.id)
                res = await _execute_step(child, registry, child_inputs, item_ctx)
                await context.check_cancellation()
                dumped = res.model_dump(mode="json")
                if dumped.get("truncated") is True and index not in truncated_items:
                    truncated_items.append(index)
                if dumped.get("safe") is False and index not in unsafe_items:
                    unsafe_items.append(index)
                if (
                    isinstance(dumped.get("total_pages"), int)
                    and isinstance(dumped.get("extracted_pages"), int)
                    and dumped["extracted_pages"] < dumped["total_pages"]
                    and index not in incomplete_items
                ):
                    incomplete_items.append(index)
                inner_steps[child.id] = {"output": dumped}
            projected = _resolve(step.output, item_state, canonical=True, allow_item=True)
            if isinstance(projected, dict):
                if projected.get("safe") is False and index not in unsafe_items:
                    unsafe_items.append(index)
                if (
                    isinstance(projected.get("total_pages"), int)
                    and isinstance(projected.get("extracted_pages"), int)
                    and projected["extracted_pages"] < projected["total_pages"]
                    and index not in incomplete_items
                ):
                    incomplete_items.append(index)
            items_out.append(projected)
            if save_item_checkpoint is not None:
                await save_item_checkpoint(step.id, index, projected)
        except (WorkflowExecutionError, WorkflowSpecError, ToolError) as exc:
            if step.on_error != "skip_item":
                raise
            err = {"index": index, "error_type": type(exc).__name__, "message": str(exc)}
            failed_items.append(err)
            if save_item_checkpoint is not None:
                await save_item_checkpoint(step.id, index, {"_failed": True, "error": err})
    blocked = bool(failed_items or truncated_items or incomplete_items or unsafe_items)
    return {
        "items": items_out,
        "failed_items": failed_items,
        "incomplete_items": incomplete_items,
        "truncated_items": truncated_items,
        "unsafe_items": unsafe_items,
        "count": len(items_out),
        "source_count": len(raw_items),
        "partial": bool(failed_items),
        "complete": not blocked,
        "safe": not unsafe_items,
        "eligibility_blocked": blocked,
        "empty": False,
    }


def _run_collect(step: CanonicalStepSpec, state: dict[str, Any]) -> dict[str, Any]:
    resolved = _resolve(step.inputs, state, canonical=True)
    if not isinstance(resolved, dict) or not isinstance(resolved.get("from"), list):
        raise WorkflowSpecError(f"Step '{step.id}': collect input.from must resolve to an array")
    source_items: list[Any] = resolved["from"]
    field = resolved.get("field")
    flatten = bool(resolved.get("flatten", False))
    pick = resolved.get("pick") if isinstance(resolved.get("pick"), list) else None
    collected: list[Any] = []
    for idx, entry in enumerate(source_items):
        val = entry.get(field) if isinstance(entry, dict) and isinstance(field, str) else entry
        if val is None:
            continue
        if flatten and isinstance(val, list):
            for elem in val:
                if isinstance(elem, dict):
                    item = {k: v for k, v in elem.items() if k in pick} if pick is not None else elem
                    if resolved.get("tag_source_index") and (pick is None or "source_index" in pick):
                        origin_idx = (
                            entry["source_index"]
                            if isinstance(entry, dict)
                            and isinstance(entry.get("source_index"), int)
                            and not isinstance(entry.get("source_index"), bool)
                            else idx
                        )
                        item = {**item, "source_index": origin_idx}
                    collected.append(item)
                else:
                    collected.append(elem)
        else:
            collected.append({k: v for k, v in val.items() if k in pick} if pick is not None and isinstance(val, dict) else val)
    return {
        "items": collected,
        "count": len(collected),
        "source_count": len(source_items),
        "empty": len(collected) == 0,
    }


async def _run_validated_workflow(
    spec: WorkflowDefinition,
    registry: ToolRegistry,
    inputs: dict[str, Any],
    context: ToolContext,
    *,
    checkpoints: Mapping[str, StepOutput] | None = None,
    save_checkpoint: Callable[[str, StepOutput], Awaitable[None]] | None = None,
    suspend_approval: Callable[[str, HumanApprovalOutput], Awaitable[None]] | None = None,
    item_checkpoints: Mapping[str, Mapping[str, Any]] | None = None,
    save_item_checkpoint: Callable[[str, int, Any], Awaitable[None]] | None = None,
) -> Any:
    """Execute a definition already validated against this registry."""
    if suspend_approval is None and any((s.tool, s.version) == HUMAN_APPROVAL for s in spec.steps):
        raise WorkflowSpecError("Human Approval requires isolated durable execution")
    step_results: dict[str, Any] = {}
    state = {"input": validate_workflow_inputs(spec, inputs), "steps": step_results}
    canonical = isinstance(spec, CanonicalWorkflowSpec)
    checkpoints = checkpoints or {}
    if checkpoints:
        _restore_checkpoints(spec, registry, state, checkpoints)
    for step in spec.steps[len(checkpoints) :]:
        try:
            should_run = _should_run(step, state)
        except WorkflowSpecError as exc:
            raise WorkflowSpecError(f"Step '{step.id}': {exc}") from exc

        output = None
        if should_run and isinstance(step, CanonicalStepSpec) and step.tool == "for_each":
            output = await _run_for_each(
                step,
                registry,
                state,
                context,
                item_checkpoints=(item_checkpoints or {}).get(step.id),
                save_item_checkpoint=save_item_checkpoint,
            )
        elif should_run and isinstance(step, CanonicalStepSpec) and step.tool == "collect":
            output = _run_collect(step, state)
        elif should_run:
            try:
                step_inputs = _resolve(step.inputs, state, canonical=canonical)
                if not isinstance(step_inputs, dict):
                    raise WorkflowSpecError("Step inputs must resolve to an object")
            except WorkflowSpecError as exc:
                raise WorkflowSpecError(f"Step '{step.id}': {exc}") from exc
            result = await _execute_step(step, registry, step_inputs, context)
            await context.check_cancellation()
            if (step.tool, step.version) == HUMAN_APPROVAL:
                if not isinstance(result, HumanApprovalOutput) or result.outcome != "pending":
                    raise WorkflowExecutionError("Approval tool must return a pending request")
                assert suspend_approval is not None
                await suspend_approval(step.id, result)
                return WorkflowSuspended()
            output = result.model_dump(mode="json")
        if save_checkpoint is not None:
            await save_checkpoint(step.id, output)
        if output is not None:
            step_results[step.id] = {"output": output}
    await context.check_cancellation()
    return _resolve(spec.output, state, canonical=canonical)
