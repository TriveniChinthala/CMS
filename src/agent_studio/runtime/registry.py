import json
import re
from copy import deepcopy
from hashlib import sha256

from agent_studio.core.exceptions import DuplicateToolError, InvalidToolError, ToolNotFoundError
from agent_studio.tools.base import BaseTool, Tool

_LEGACY_NAME = re.compile(r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+")
_CANONICAL_NAME = re.compile(r"[a-z][a-z0-9_]*")
_SEMVER = re.compile(r"^\d+\.\d+\.\d+$")

# Explicit pins; the rich Reader candidates remain isolated.
_ENABLED_CANONICAL_TOOLS = {
    ("coverage_validator", "1.0.0"),
    ("pdf_extract", "2.0.0"),
    ("pdf_extract", "2.1.0"),
}
_RICH_PI_CANDIDATE_PINS = {("pdf_extract", "3.1.0"), ("rich_pdf_project_pi", "0.1.0")}
_HARVEST_CANDIDATE_PINS = {
    ("harvest_read_documents", "0.1.0"),
    ("harvest_ground_claims", "0.1.0"),
    ("harvest_review_drafts", "0.1.0"),
}
_ISOLATED_CATALOG_HASHES = {
    ("chunker", "1.0.0"): "5ec1f8dc442879d9484fb0ac24f0bd4154c333f8bd0ebd3a9ac61a09d0927ced",
    ("chunker", "1.1.0"): "90489d0fc29c99458fcf235c7deb8e36f2a186937bf353e4c2cbc12af0522f96",
    ("claim_finder", "1.0.0"): "886f4a46405643a2386f51e4569967a25c9b9ae6d4a3c9be77a1b8261295c9cd",
    ("claim_finder", "1.1.0"): "2c4ec5b4bca170cdc1ecee80e7a7d2a632a64647b332562d2e4852046b89062e",
    ("claim_finder", "1.2.0"): "202dd45fecce382f4c060cc2c44ef9ae25a63fa75d4127d2b3084df114827f47",
    (
        "duplicate_check",
        "1.0.0",
    ): "975e5f1b93abd05fee8aa896a05f3905d7dcb211d60e79eb1325bfcef738ec86",
    (
        "duplicate_check",
        "1.1.0",
    ): "824af729930a13a2410439438515fac65923f930e306d1a4971fed981c12aaad",
    (
        "evidence_evaluator",
        "1.0.0",
    ): "5949c1bf14704ba1901d6a268f2337ee4421be1d9705b4176818c01338a2d1c9",
    (
        "evidence_evaluator",
        "1.1.0",
    ): "240d1e567a9e4d8edeb347afb5187fee56d131cddfddc64cdda718b981970b04",
    (
        "evidence_evaluator",
        "1.2.0",
    ): "3d4a2ff29f438ba40932861a232716947d3c9b11c2382debcbb7ac368615756f",
    ("llm_task", "1.0.0"): "68a2d82904600aebfb42f3483293021d7fd7b40fe4e1b514235fca5e3d9ff337",
    (
        "output_formatter",
        "1.0.0",
    ): "032b26f106e9a8ba1b09cc11ffd63046c55f08c8c02c4798f56cc510a358adc9",
    (
        "output_formatter",
        "1.1.0",
    ): "3ef7d7cfbd420ca20535fb9e328e5b2e7e763e2e6be3859791270d236e275b23",
    (
        "pi_section_extract",
        "2.0.0",
    ): "4bd575e4a29bd9465050edd78be44ff9d6df8f763cc9e416121b567c92421183",
    ("safety_check", "1.0.0"): "3f56a420dc5c39cc32bda17de24c26822e9e54e255ddecf0544c0fae22794e92",
    (
        "source_verifier",
        "1.0.0",
    ): "874af365197073ba51f0cfd2093c3770d7af77d4685546d7ebeebe858ed2e03a",
    (
        "source_verifier",
        "1.1.0",
    ): "bd75f9e2ea97c838922ea335c7b9e65c2f55f9886e0f7d6e3352811fc488b7b5",
}


def compute_tool_metadata_hash(metadata: dict) -> str:
    fields = {
        key: metadata[key]
        for key in ("name", "version", "description", "input_schema", "output_schema")
    }
    fields["uses_llm"] = bool(metadata.get("uses_llm", False))
    fields["config_schema"] = metadata.get("config_schema")
    encoded = json.dumps(fields, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return sha256(encoded.encode("utf-8")).hexdigest()


class ToolRegistry:
    def __init__(
        self,
        *,
        enforce_approved_names: bool = False,
        include_catalog: bool = False,
        include_pi_validation_candidate: bool = False,
        include_human_approval_candidate: bool = False,
        include_rich_pi_candidate: bool = False,
        include_harvest_candidate: bool = False,
        include_review_only_pi: bool = False,
        include_pi_writer_candidate: bool = False,
        include_harvest_writer_candidate: bool = False,
    ) -> None:
        self._tools: dict[tuple[str, str], BaseTool] = {}
        self._canonical_metadata: dict[tuple[str, str], dict] = {}
        self._enforce_approved_names = enforce_approved_names
        self._include_catalog = include_catalog
        self._include_pi_validation_candidate = include_pi_validation_candidate
        self._include_human_approval_candidate = include_human_approval_candidate
        self._include_rich_pi_candidate = include_rich_pi_candidate
        self._include_harvest_candidate = include_harvest_candidate
        self._include_review_only_pi = include_review_only_pi
        self._include_pi_writer_candidate = include_pi_writer_candidate
        self._include_harvest_writer_candidate = include_harvest_writer_candidate

    def register(self, tool: BaseTool) -> None:
        if not isinstance(tool, BaseTool):
            raise InvalidToolError("Registered tools must implement BaseTool")
        legacy = isinstance(tool, Tool)
        schema_attrs = (
            ("input_schema", "output_schema") if legacy else ("input_model", "output_model")
        )
        for attr in ("name", "version", "description", *schema_attrs):
            if not hasattr(tool, attr):
                raise InvalidToolError(f"{type(tool).__name__} is missing '{attr}'")
        pattern = _LEGACY_NAME if legacy else _CANONICAL_NAME
        if not isinstance(tool.name, str) or not pattern.fullmatch(tool.name):
            raise InvalidToolError(f"Invalid tool name '{tool.name}', expected {pattern.pattern}")
        if not isinstance(tool.version, str) or not _SEMVER.fullmatch(tool.version):
            raise InvalidToolError(f"Invalid version '{tool.version}', expected like 1.0.0")
        key = (tool.name, tool.version)
        reviewed_pi = self._include_review_only_pi and key == ("pi_section_extract", "2.0.0")
        isolated_hash = _ISOLATED_CATALOG_HASHES.get(key) if self._include_catalog or reviewed_pi else None
        if (
            not legacy
            and self._enforce_approved_names
            and not (
                (key in _ENABLED_CANONICAL_TOOLS and tool.production_ready)
                or (
                    isolated_hash
                    and tool.registration_status == "isolated_catalog"
                    and not tool.production_ready
                )
                or (
                    self._include_human_approval_candidate
                    and key == ("human_approval", "1.0.0")
                    and tool.registration_status == "integration_pending"
                    and not tool.production_ready
                )
                or (
                    self._include_pi_validation_candidate
                    and key == ("pi_result_validator", "1.0.0")
                    and tool.registration_status == "pending_contract_approval"
                    and not tool.production_ready
                )
                or (
                    self._include_pi_writer_candidate
                    and key == ("database_writer", "1.0.0")
                    and tool.registration_status == "pending_contract_approval"
                    and not tool.production_ready
                )
                or (
                    self._include_harvest_writer_candidate
                    and key == ("database_writer", "2.0.0")
                    and tool.registration_status == "pending_contract_approval"
                    and not tool.production_ready
                )
                or (
                    self._include_rich_pi_candidate
                    and key in _RICH_PI_CANDIDATE_PINS
                    and tool.registration_status == "pending_contract_approval"
                    and not tool.production_ready
                )
                or (
                    self._include_harvest_candidate
                    and key in _HARVEST_CANDIDATE_PINS
                    and tool.registration_status == "pending_contract_approval"
                    and not tool.production_ready
                )
            )
        ):
            raise InvalidToolError(f"Canonical tool '{tool.name}' is not enabled")
        if key in self._tools:
            raise DuplicateToolError(f"Duplicate tool: {tool.name}@{tool.version}")
        if not legacy:
            metadata = self._describe(tool)
            metadata["production_ready"] = tool.production_ready
            metadata["registration_status"] = tool.registration_status
            metadata["metadata_sha256"] = compute_tool_metadata_hash(metadata)
            if isolated_hash and isolated_hash != metadata["metadata_sha256"]:
                raise InvalidToolError(
                    f"Canonical tool '{tool.name}' does not match its published pin"
                )
            self._canonical_metadata[key] = metadata
        self._tools[key] = tool

    def get(self, name: str, version: str) -> BaseTool:
        try:
            return self._tools[(name, version)]
        except KeyError:
            raise ToolNotFoundError(f"Tool not registered: {name}@{version}") from None

    def keys(self) -> list[str]:
        return sorted(f"{n}@{v}" for n, v in self._tools)

    def has(self, name: str, version: str | None = None) -> bool:
        return (
            name in self.registered_names() if version is None else (name, version) in self._tools
        )

    def registered_names(self) -> set[str]:
        return {name for name, _ in self._tools}

    def registered_versions(self) -> set[tuple[str, str]]:
        return set(self._tools)

    def production_keys(self) -> list[str]:
        return sorted(
            f"{name}@{version}"
            for (name, version), metadata in self._canonical_metadata.items()
            if metadata["production_ready"]
        )

    def describe(self) -> list[dict]:
        return [self.describe_one(*key) for key in sorted(self._tools)]

    def describe_one(self, name: str, version: str) -> dict:
        tool = self.get(name, version)
        metadata = self._canonical_metadata.get((name, version))
        return self._describe(tool) if metadata is None else deepcopy(metadata)

    def verify_immutable(self, name: str, version: str, candidate_metadata: dict) -> None:
        expected = self.describe_one(name, version)
        if compute_tool_metadata_hash(expected) != compute_tool_metadata_hash(candidate_metadata):
            raise DuplicateToolError(f"Tool {name}@{version} is immutable")

    @staticmethod
    def _describe(tool: BaseTool) -> dict:
        config = tool.config_type()
        if isinstance(tool, Tool):
            input_schema = tool.input_type().model_json_schema()
            output_schema = tool.output_type().model_json_schema()
        else:
            input_schema = tool.input_schema()
            output_schema = tool.output_schema()
        return {
            "name": tool.name,
            "version": tool.version,
            "description": tool.description,
            "uses_llm": tool.uses_llm,
            "timeout_seconds": tool.timeout_seconds,
            "input_schema": input_schema,
            "output_schema": output_schema,
            "config_schema": (
                (config.model_json_schema() if config is not None else None)
                if isinstance(tool, Tool)
                else tool.config_schema()
            ),
        }
