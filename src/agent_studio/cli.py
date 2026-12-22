"""Local utilities. Works without CMS, database or AWS."""

import argparse
import asyncio
import json
import sys
from pathlib import Path

from agent_studio.bootstrap import build_context, build_registry
from agent_studio.core.config import get_settings
from agent_studio.core.logging import configure_logging
from agent_studio.runtime.executor import execute_tool


def _split(spec: str) -> tuple[str, str]:
    name, _, version = spec.partition("@")
    if not version:
        raise SystemExit("Use NAME@VERSION, for example pdf.extract@1.0.0")
    return name, version


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="agent-studio", description="Agent Studio local utilities"
    )
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list-tools", help="Show registered tools and their schemas")
    run = sub.add_parser("run-tool", help="Run one tool with a JSON input file")
    run.add_argument("tool", help="NAME@VERSION")
    run.add_argument("--input", required=True, type=Path, help="JSON file with the tool input")
    run.add_argument("--output", type=Path, help="Write result JSON here instead of stdout")
    args = parser.parse_args(argv)

    settings = get_settings()
    configure_logging(settings.log_level)
    registry = build_registry()

    if args.command == "list-tools":
        print(json.dumps(registry.describe(), indent=2))
        return

    name, version = _split(args.tool)
    inputs = json.loads(args.input.read_text(encoding="utf-8"))
    context = build_context(settings, execution_id="local-cli")
    result = asyncio.run(execute_tool(registry, name, version, inputs, context))
    text = result.model_dump_json(indent=2)
    if args.output:
        args.output.write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text + "\n")


if __name__ == "__main__":
    main()
