"""Combines semgrep-rules/*/*.yml into semgrep-rules/rules.json, the one file Semgrep is given.

Semgrep needs about 30 seconds to open every rule file on its own, for each scan, and 4 for this one. The image build
runs this. To scan outside the image, run it with the Python that has Semgrep installed.
"""
import json
from pathlib import Path

from ruamel.yaml import YAML

folder = Path(__file__).resolve().parent.parent / "semgrep-rules"
rules = []
for path in sorted(folder.glob("*/*.yml")):
    (rule,) = YAML(typ="safe").load(path.read_text(encoding="utf-8"))["rules"]
    if rule["id"] != path.stem:
        raise SystemExit(f"{path} holds the rule {rule['id']}")
    # This name is part of stored fingerprints.
    rules.append({**rule, "id": f"{path.parent.name}.{rule['id']}"})
if not rules:
    raise SystemExit(f"No rules in {folder}")
(folder / "rules.json").write_text(json.dumps({"rules": rules}), encoding="utf-8")
print(f"{len(rules)} Semgrep rules")
