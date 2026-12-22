import importlib
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASELINE = json.loads((ROOT / "evidence/baseline.json").read_text())
sys.path.insert(0, os.environ.get("C07_UPSTREAM_SRC", BASELINE["agent_snapshot"]["root"]))
sys.path.insert(
    0, os.environ.get("C07_FOUNDATION_ROOT", str(Path(BASELINE["foundation"]["root"]).parent))
)
# Overlay only the prepared modules; import all contracts/errors from unchanged source.
for name in ("adapters", "ports"):
    package = importlib.import_module("agent_studio." + name)
    package.__path__.insert(0, str(ROOT / "patch/src/agent_studio" / name))
os.environ["AWS_EC2_METADATA_DISABLED"] = "true"
