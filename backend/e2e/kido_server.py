"""The real Kido service for playground.e2e.test.ts, with a scripted model: no AI account, cost or randomness.

Usage: python kido_server.py PORT RESULTS_DIR EDITS_JSON     (needs `pip install kido-cli[server]` from Kido's repository)
Local clone paths are allowed here, which `kido serve` never does."""

import json
import os
import sys

import uvicorn

from kido.server.app import create_app


class ScriptedModel:
    def __init__(self, edits):
        self.replies = [json.dumps({"action": "tool", "tool": "edit_file", "arguments": edit}) for edit in edits]

    def chat(self, messages, structured=False):
        return self.replies.pop(0) if self.replies else json.dumps({"action": "final", "answer": "Upgraded lodash."})


port, results, edits = sys.argv[1:4]
app = create_app(os.environ["KIDO_SERVICE_TOKEN"], provider_factory=lambda model: ScriptedModel(json.loads(edits)),
                 allow_local_repos=True, results_dir=results)
uvicorn.run(app, host="127.0.0.1", port=int(port), log_level="warning")
