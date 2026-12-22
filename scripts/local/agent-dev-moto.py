"""Checkpoint the two versioned fixture buckets and restore them with their exact version IDs.

Supports per-database checkpoint files (moto-checkpoint.json for cms_agent_int003c_test,
moto-checkpoint-<db>.json for other local DBs) sharing content-addressed moto-blobs/, and
continuously checkpoints S3 mutations while running so uploads survive hard kills, restarts,
rebuilds, and environment switches.
"""

import argparse
import hashlib
import json
import re
import threading
import time
from contextlib import closing
from pathlib import Path

import boto3
from botocore.config import Config


def checkpoint_path(lab: Path, db_name: str | None) -> Path:
    if not db_name or db_name == "cms_agent_int003c_test":
        return lab / "moto-checkpoint.json"
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", db_name)
    return lab / f"moto-checkpoint-{safe}.json"


def clients(lab: Path):
    transport = json.loads((lab / "transport-evidence.json").read_bytes())
    if transport["endpoint"] != "http://127.0.0.1:55781" or transport["region"] != "us-east-1":
        raise RuntimeError("The development emulator must be the registered loopback service")
    for name in ("requests_url", "responses_url"):
        if not transport[name].startswith(transport["endpoint"] + "/123456789012/int003c-"):
            raise RuntimeError("Unexpected fixture queue URL")
    args = dict(
        endpoint_url=transport["endpoint"],
        region_name=transport["region"],
        aws_access_key_id="isolated-local",
        aws_secret_access_key="isolated-local",
        config=Config(
            connect_timeout=2,
            read_timeout=6,
            proxies={},
            ignore_configured_endpoint_urls=True,
            s3={"addressing_style": "path"},
        ),
    )
    return transport, boto3.client("sqs", **args), boto3.client("s3", **args)


def _snapshot_queues(sqs, transport) -> dict:
    queues = {}
    for key in ("requests_url", "responses_url"):
        url = transport[key]
        attrs = sqs.get_queue_attributes(QueueUrl=url, AttributeNames=["All"])["Attributes"]
        if any(
            int(attrs.get(name, 0))
            for name in (
                "ApproximateNumberOfMessages",
                "ApproximateNumberOfMessagesNotVisible",
                "ApproximateNumberOfMessagesDelayed",
            )
        ):
            print(f"Note: queue '{url.rsplit('/', 1)[1]}' has in-flight messages; exporting S3 state anyway.", flush=True)
        queues[url.rsplit("/", 1)[1]] = {
            name: attrs[name]
            for name in (
                "VisibilityTimeout",
                "MessageRetentionPeriod",
                "ReceiveMessageWaitTimeSeconds",
                "DelaySeconds",
                "MaximumMessageSize",
            )
            if name in attrs
        }
    return queues


def _write_checkpoint(lab: Path, target: Path, queues: dict, objects: dict) -> None:
    pending = target.with_suffix(".tmp")
    pending.write_text(json.dumps(dict(format=1, queues=queues, objects=objects)), encoding="utf-8")
    pending.replace(target)


def _export_s3_objects(lab: Path, s3, transport) -> tuple[dict, tuple]:
    objects = {}
    fingerprint = []
    blobs = lab / "moto-blobs"
    blobs.mkdir(exist_ok=True)
    for field in ("source_bucket", "artifact_bucket"):
        bucket = transport[field]
        if s3.get_bucket_versioning(Bucket=bucket).get("Status") != "Enabled":
            raise RuntimeError("The fixture bucket is no longer versioned")
        entries = []
        for page in s3.get_paginator("list_object_versions").paginate(Bucket=bucket, PaginationConfig={"PageSize": 50}):
            for marker in page.get("DeleteMarkers", []):
                entries.append(dict(key=marker["Key"], version=marker["VersionId"], deleted=True))
                fingerprint.append((bucket, marker["Key"], marker["VersionId"], True))
            for obj in page.get("Versions", []):
                name, version = obj["Key"], obj["VersionId"]
                item = s3.get_object(Bucket=bucket, Key=name, VersionId=version)
                with closing(item["Body"]) as body:
                    data = body.read()
                digest = hashlib.sha256(data).hexdigest()
                blob = blobs / digest
                if not blob.exists():
                    tmp = blob.with_suffix(".tmp")
                    tmp.write_bytes(data)
                    tmp.replace(blob)
                entry = dict(key=name, version=version, sha256=digest)
                for attr in ("ContentType", "CacheControl", "ContentDisposition", "ContentEncoding", "ContentLanguage", "Metadata"):
                    if attr in item:
                        entry.setdefault("headers", {})[attr] = item[attr]
                entry["tags"] = s3.get_object_tagging(Bucket=bucket, Key=name, VersionId=version).get("TagSet", [])
                entries.append(entry)
                fingerprint.append((bucket, name, version, False))
        objects[bucket] = entries
    return objects, tuple(sorted(fingerprint))


def _s3_model_fingerprint(model, transport) -> tuple:
    fp = []
    for field in ("source_bucket", "artifact_bucket"):
        bucket_name = transport[field]
        bucket = model.buckets.get(bucket_name)
        if bucket is None:
            continue
        for key in bucket.keys:
            for item in bucket.keys.getlist(key):
                fp.append((bucket_name, key, item.version_id, bool(getattr(item, "_is_delete_marker", False))))
    return tuple(sorted(fp))


def export(lab: Path, db_name: str | None = None):
    transport, sqs, s3 = clients(lab)
    target = checkpoint_path(lab, db_name)
    with closing(sqs), closing(s3):
        queues = _snapshot_queues(sqs, transport)
        objects, _ = _export_s3_objects(lab, s3, transport)
    _write_checkpoint(lab, target, queues, objects)
    print(f"Checkpoint saved to {target.name} with {sum(map(len, objects.values()))} exact object versions.", flush=True)


def serve(lab: Path, db_name: str | None = None):
    from moto.core import DEFAULT_ACCOUNT_ID
    from moto.s3.models import s3_backends
    from moto.server import ThreadedMotoServer

    target = checkpoint_path(lab, db_name)
    transport_data = json.loads((lab / "transport-evidence.json").read_bytes())
    if target.exists():
        checkpoint = json.loads(target.read_text(encoding="utf-8"))
        if checkpoint.get("format") != 1:
            raise RuntimeError("Unsupported development emulator checkpoint")
    else:
        # First run for an isolated local DB clone: start clean without touching the default fixture checkpoint.
        checkpoint = {
            "format": 1,
            "queues": {
                transport_data["requests_url"].rsplit("/", 1)[1]: {},
                transport_data["responses_url"].rsplit("/", 1)[1]: {},
            },
            "objects": {
                transport_data["source_bucket"]: [],
                transport_data["artifact_bucket"]: [],
            },
        }
        _write_checkpoint(lab, target, checkpoint["queues"], checkpoint["objects"])

    server = ThreadedMotoServer(ip_address="127.0.0.1", port=55781, verbose=False)
    server.start()
    stop_event = threading.Event()
    try:
        transport, sqs, s3 = clients(lab)
        with closing(sqs), closing(s3):
            for queue, attrs in checkpoint["queues"].items():
                if sqs.create_queue(QueueName=queue, Attributes=attrs)["QueueUrl"] not in (transport["requests_url"], transport["responses_url"]):
                    raise RuntimeError("Restored queue identity does not match the fixture")
            model = s3_backends[DEFAULT_ACCOUNT_ID]["aws"]
            for bucket, entries in checkpoint["objects"].items():
                if bucket not in (transport["source_bucket"], transport["artifact_bucket"]):
                    raise RuntimeError("Unexpected restored bucket")
                s3.create_bucket(Bucket=bucket)
                s3.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
                for entry in reversed(entries):
                    key, version = entry["key"], entry["version"]
                    if entry.get("deleted"):
                        result = s3.delete_object(Bucket=bucket, Key=key)
                    else:
                        digest = entry["sha256"]
                        if len(digest) != 64 or any(char not in "0123456789abcdef" for char in digest):
                            raise RuntimeError("Invalid local snapshot digest")
                        data = (lab / "moto-blobs" / digest).read_bytes()
                        if hashlib.sha256(data).hexdigest() != digest:
                            raise RuntimeError("Development S3 checkpoint object failed SHA-256 verification")
                        result = s3.put_object(Bucket=bucket, Key=key, Body=data, **entry.get("headers", {}))
                    last = model.buckets[bucket].keys.getlist(key)[-1]
                    if last.version_id != result["VersionId"]:
                        raise RuntimeError("Installed Moto cannot restore fixture version IDs")
                    last._version_id = version  # Moto's local model only, never a real AWS request.
                    if not entry.get("deleted"):
                        s3.head_object(Bucket=bucket, Key=key, VersionId=version)
                        if entry["tags"]:
                            s3.put_object_tagging(Bucket=bucket, Key=key, VersionId=version, Tagging={"TagSet": entry["tags"]})
            last_fp = _s3_model_fingerprint(model, transport)
            queues_snapshot = dict(checkpoint["queues"])
        (lab / "moto-restored").touch()

        # Continuous auto-checkpoint: persist any new/deleted S3 object version within ~1.5s.
        def _auto_checkpoint():
            nonlocal last_fp
            while not stop_event.wait(1.5):
                try:
                    fp = _s3_model_fingerprint(model, transport)
                    if fp != last_fp:
                        _, s_sqs, s_s3 = clients(lab)
                        with closing(s_sqs), closing(s_s3):
                            objects, actual_fp = _export_s3_objects(lab, s_s3, transport)
                            _write_checkpoint(lab, target, queues_snapshot, objects)
                            last_fp = actual_fp
                except Exception as exc:
                    print(f"Auto-checkpoint warning: {exc}", flush=True)

        bg = threading.Thread(target=_auto_checkpoint, daemon=True)
        bg.start()
        while True:
            time.sleep(1)
    finally:
        stop_event.set()
        server.stop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("export", "serve"))
    parser.add_argument("lab", type=Path)
    parser.add_argument("db_name", nargs="?", default=None)
    args = parser.parse_args()
    lab = args.lab.resolve(strict=True)
    script_dir = Path(__file__).resolve().parent
    allowed_parents = {
        script_dir,
        script_dir.parents[2] / ".local" if len(script_dir.parents) >= 3 else script_dir,
    }
    if lab.parent not in allowed_parents or not lab.name.startswith("manual-"):
        parser.error("use the local registered development directory")
    (export if args.action == "export" else serve)(lab, args.db_name)
