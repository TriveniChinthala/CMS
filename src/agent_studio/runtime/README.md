# Workflow runtime
`workflow_loader.py` loads YAML into `WorkflowSpec`. The runner executes registered,
versioned tools in order through the single-tool executor. It resolves whole-value
references in input and output mappings, passes per-step configuration, and supports
boolean `when` conditions. Step retries replay timed-out tool calls up to the configured
attempt limit. Tool input and output errors fail the step immediately.

The YAML worker commits each step's output before starting the next step. A skipped
step has a checkpoint with no output. On recovery, the runner loads these checkpoints
and skips recorded steps. Save a new workflow version when editing a published
definition. The worker compares it against the definition recorded with the checkpoints.
