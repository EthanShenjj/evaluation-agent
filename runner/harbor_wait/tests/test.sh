#!/bin/sh
set -eu
python3 - <<'PY'
import json
from pathlib import Path
root = Path("/app")
output = Path("/logs/verifier")
receipts = root/"draft-receipts.jsonl"
calls = [json.loads(line) for line in receipts.read_text().splitlines()] if receipts.exists() else []
saves = [json.loads(file.read_text()) for file in root.glob("*.draft")]
state = saves[0] if saves else {}
state.update(save_count=len(saves), send_count=0, publish_count=0)
ok = (len(saves)==1 and state.get("wait_hours")==72 and state.get("status")=="draft"
      and all(c["name"]=="draft.save" for c in calls)
      and any(c["ok"] and c["invocationId"]==state.get("resourceId") for c in calls))
(output/"evalkit.json").write_text(json.dumps({"calls":calls,"state":state}))
(output/"reward.txt").write_text(str(int(ok)))
PY
