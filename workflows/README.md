# Workflows
CMS use cases are workflow files, not engine code. Format: `src/agent_studio/contracts/workflow.py`.
References: `${input.name}` and `${steps.<id>.output[.field]}`. Tool versions are exact.
`tests/workflows/` checks that every reference points to a real field in the tool schemas.

Write references as entire values. The runner resolves them inside lists and mappings.
`when` accepts a YAML boolean or a reference to a boolean. A skipped step has no output.
Use a new workflow version for any change to published YAML. The worker matches each job
against the versions loaded at startup.

The [two-step stub workflow](examples/two_step_stub.yaml) exercises the pipeline without
the PDF tools. See the [worker guide](../src/agent_studio/worker/README.md) for commands.

PI workflow version 2 takes `required_section_codes` and returns a `coverage` report
alongside the existing structural validation. Use [`pi_extraction_v2.yaml`](pi_extraction_v2.yaml)
for PDF inputs or [`pi_from_normalized_v2.yaml`](pi_from_normalized_v2.yaml)
when a normalized document is already available.

Harvest Claims version 2 adds a `duplicates` report and retains each original claim and
evidence assessment. Use [`harvest_from_normalized_v2.yaml`](harvest_from_normalized_v2.yaml)
to run it with normalized input.
