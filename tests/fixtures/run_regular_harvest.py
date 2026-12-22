"""Run the normal regular Worker against isolated infrastructure adapters."""

import asyncio
import json
import os
import sys
from urllib.parse import urlsplit

import psycopg
from psycopg.conninfo import conninfo_to_dict

from agent_studio.adapters.aws_clients import build_isolated_aws_client, validate_loopback_urls
from agent_studio.core.config import SharedWorkerSettings
from agent_studio.worker.shared_service import regular_tool_pins, run_shared_service, verify_regular_database


settings = SharedWorkerSettings(_env_file=None)
endpoint = os.environ["CMS_REGULAR_TEST_MOTO"]
validate_loopback_urls(endpoint, endpoint + "/123456789012/req", endpoint + "/123456789012/res")
dsn = settings.database_url.get_secret_value()
assert settings.regular_enabled and settings.regular_harvest_approved and not settings.isolated_test
assert (conninfo_to_dict(dsn)["host"], conninfo_to_dict(dsn)["dbname"]) == ("127.0.0.1", "cms_agent_regular_tls_test")
assert urlsplit(settings.cms_completion_url).hostname == "127.0.0.1"


class MotoQueues:
    def __init__(self, client):
        self.client = client

    def __getattr__(self, name):
        call = getattr(self.client, name)

        def invoke(**arguments):
            if "QueueUrl" in arguments:
                url = arguments["QueueUrl"]
                assert url in (settings.request_queue_url, settings.response_queue_url)
                arguments["QueueUrl"] = endpoint + urlsplit(url).path
            return call(**arguments)

        return invoke


def fixture_cloud(service, region):
    client = build_isolated_aws_client(service, endpoint, region)
    return MotoQueues(client) if service == "sqs" else client


if sys.argv[1] == "preflight":
    verify_regular_database(settings)
    with psycopg.connect(dsn) as connection:
        assert connection.execute("SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()").fetchone() == (True,)
        for table in ("public.claims", "public.tenant_anthropic_settings", "agent.model_aliases", "agent.prompts"):
            assert connection.execute("SELECT has_table_privilege(current_user,%s,'SELECT')", (table,)).fetchone() == (False,)
        assert connection.execute("SELECT has_any_column_privilege(current_user,'agent.approval_tasks','UPDATE')").fetchone() == (False,)
    print(json.dumps(regular_tool_pins(settings)))
elif sys.argv[1] == "once":
    asyncio.run(run_shared_service(settings, once=True, stop=asyncio.Event(), regular_aws_client=fixture_cloud))
else:
    raise ValueError("Use preflight or once")
