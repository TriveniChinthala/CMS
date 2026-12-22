# Contributing

## Workflow
Branch from `main` as `feat/<scope>` and open a pull request. No direct pushes to `main`. CI (ruff and pytest) must pass and one person must approve.

## Adding a tool
1. Use the folder that already exists under `src/agent_studio/tools/document/` or `tools/pharma/`. Read its `schemas.py`, which is the agreed contract.
2. Add `tool.py` with a class that subclasses `Tool` (`tools/base.py`). Set `name`, `version`, `description`, `input_schema`, `output_schema`.
3. Prompts go in the tool folder (`prompts/v1.txt`). Never inline long prompts or hardcode model names. Use model aliases.
4. Get storage and LLM from `ToolContext` only.
5. Register the tool in `bootstrap.py`.
6. Add tests under `tests/tools/<same path>/`, using synthetic fixtures in `tests/fixtures/`.

Changing a shared contract in `contracts/` or a tool's `schemas.py` needs review from the owners of the tools that use it. Run `pytest` and the workflow tests to see what breaks.

## Never
Import CMS code. Read CMS tables. Implement claim library CRUD. Call one tool from another. Commit real documents, keys or `.env` files. Add execution endpoints before authorization exists.

## Local checks
```
ruff check . && ruff format --check . && pytest -q
```
