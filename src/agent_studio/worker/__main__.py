"""Commands for submitting jobs and running the outbox publisher or workers."""

import argparse
import asyncio
import json
from functools import partial
from pathlib import Path

from pydantic import ValidationError

from agent_studio.application.dead_letters import replay_next
from agent_studio.application.health import PipelineHealthMonitor
from agent_studio.application.outbox import publisher_operation
from agent_studio.bootstrap import (
    build_completion_dlq_depth_probe,
    build_dead_letter_queue,
    build_dlq_depth_probe,
    build_job_queue,
    build_job_store,
    build_response_queue,
    build_yaml_job_runner,
)
from agent_studio.core.config import SharedWorkerDatabaseSettings, SharedWorkerSettings, get_settings
from agent_studio.core.exceptions import AgentStudioError
from agent_studio.core.logging import configure_logging
from agent_studio.runtime.stub_workflow import WORKFLOW_ID, WORKFLOW_VERSION, run_stub
from agent_studio.runtime.workflow_loader import load_workflow
from agent_studio.runtime.workflow_runner import validate_workflow_inputs
from agent_studio.worker.job_worker import process_next
from agent_studio.worker.service import serve as _serve


async def _monitor_health(
    monitor: PipelineHealthMonitor, interval_seconds: int, once: bool
) -> None:
    while True:
        report = await monitor.poll()
        if once:
            print(report.model_dump_json())
            return
        await asyncio.sleep(interval_seconds)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="python -m agent_studio.worker")
    commands = parser.add_subparsers(dest="command", required=True)
    submit = commands.add_parser("submit-stub", help="Store one local stub job")
    submit.add_argument("--input", type=Path, required=True)
    submit_yaml = commands.add_parser("submit-workflow", help="Store a job for a YAML workflow")
    submit_yaml.add_argument("--workflow", type=Path, required=True)
    submit_yaml.add_argument("--input", type=Path, required=True)
    status = commands.add_parser("job-status", help="Read a job and its result")
    status.add_argument("job_id")
    publisher = commands.add_parser("publish-jobs", help="Run the outbox publisher")
    publisher.add_argument("--once", action="store_true")
    commands.add_parser("replay-dead-letter", help="Replay one exhausted job from the worker DLQ")
    health = commands.add_parser(
        "monitor-health", help="Monitor queue age, dispatch backlog and DLQ depth"
    )
    health.add_argument("--once", action="store_true")
    worker = commands.add_parser("run-stub-worker", help="Consume jobs with the local stub")
    worker.add_argument("--once", action="store_true")
    yaml_worker = commands.add_parser(
        "run-workflow-worker", help="Run published or local workflows"
    )
    yaml_worker.add_argument("--workflow", type=Path, action="append", default=[])
    yaml_worker.add_argument("--stub-tools", action="store_true", help="Enable local demo tools")
    yaml_worker.add_argument("--once", action="store_true")
    shared_worker = commands.add_parser(
        "run-shared-worker", help="Run the shared CMS Worker with explicitly configured services"
    )
    shared_worker.add_argument("--once", action="store_true")
    shared_worker.add_argument("--check", action="store_true", help="Verify database and cloud metadata without consuming or dispatching jobs")
    commands.add_parser("check-regular-database", help="Verify the regular Worker login and tool fingerprints without AWS access")
    args = parser.parse_args(argv)
    settings = get_settings()
    configure_logging(settings.log_level)

    if args.command in {"run-shared-worker", "check-regular-database"}:
        from botocore.exceptions import BotoCoreError, ClientError
        from psycopg import Error as PostgresError

        from agent_studio.worker.shared_service import build_shared_service, regular_tool_pins, run_shared_service, verify_regular_database

        try:
            if args.command == "check-regular-database":
                database = SharedWorkerDatabaseSettings()
                verify_regular_database(database)
                print(json.dumps({"status": "database_preflight_passed", "regular_tenant_id": database.regular_tenant_id,
                                  "verified_database_tool_pins": regular_tool_pins(database)}))
                return
            shared = SharedWorkerSettings()
            if shared.isolated_test and settings.env != "local":
                raise AgentStudioError("Isolated shared transport requires AGENT_STUDIO_ENV=local")
            if args.check:
                with build_shared_service(shared):
                    print(json.dumps({"status": "preflight_passed", "ready_to_consume": False,
                                      "regular_tenant_id": shared.regular_tenant_id,
                                      "verified_regular_tool_pins": regular_tool_pins(shared) if shared.regular_enabled else {}}))
            else:
                asyncio.run(run_shared_service(shared, once=args.once))
        except ValidationError:
            parser.error("Invalid or missing shared Worker configuration")
        except PostgresError:
            parser.error("Shared Worker database operation failed")
        except (BotoCoreError, ClientError):
            parser.error("Shared Worker cloud service initialization failed")
        except AgentStudioError as exc:
            parser.error(str(exc))
        return

    if args.command in {"submit-stub", "run-stub-worker"} and settings.env != "local":
        parser.error("Stub commands require AGENT_STUDIO_ENV=local")

    try:
        store = build_job_store(settings)
        if args.command in {"submit-stub", "submit-workflow"}:
            inputs = json.loads(args.input.read_text(encoding="utf-8"))
            if not isinstance(inputs, dict):
                parser.error("Job input must be a JSON object")
            if args.command == "submit-workflow":
                spec = load_workflow(args.workflow)
                job = store.submit(spec.id, spec.version, validate_workflow_inputs(spec, inputs))
            else:
                job = store.submit(WORKFLOW_ID, WORKFLOW_VERSION, inputs)
        elif args.command == "job-status":
            job = store.get(args.job_id)
            if job is None:
                parser.error(f"Job {args.job_id} was not found")
        elif args.command == "replay-dead-letter":
            replayed = asyncio.run(replay_next(store, build_dead_letter_queue(settings)))
            print(json.dumps({"status": replayed or "empty"}))
            return
        elif args.command == "monitor-health":
            monitor = PipelineHealthMonitor(
                store,
                settings.worker_health,
                build_dlq_depth_probe(settings),
                completion_dlq_depth=build_completion_dlq_depth_probe(settings),
            )
            asyncio.run(
                _monitor_health(monitor, settings.worker_health.check_interval_seconds, args.once)
            )
            return
        else:
            queue = build_job_queue(settings)
            if args.command == "publish-jobs":
                dead_letters = (
                    build_dead_letter_queue(settings)
                    if settings.sqs_dead_letter_queue_url
                    else None
                )
                operation = publisher_operation(
                    store,
                    queue,
                    dispatch=settings.dispatch,
                    max_attempts=settings.worker_retry.max_attempts,
                    dead_letters=dead_letters,
                    responses=build_response_queue(settings),
                )
            else:
                runner = run_stub
                if args.command == "run-workflow-worker":
                    runner = build_yaml_job_runner(
                        settings,
                        [load_workflow(path) for path in args.workflow],
                        store,
                        include_stubs=args.stub_tools,
                    )
                operation = partial(
                    process_next, store, queue, runner, retry_policy=settings.worker_retry
                )
            asyncio.run(_serve(operation, args.once))
            return
    except (AgentStudioError, OSError, json.JSONDecodeError) as exc:
        parser.error(str(exc))
    except KeyboardInterrupt:
        return

    print(job.model_dump_json(indent=2))


if __name__ == "__main__":
    main()
