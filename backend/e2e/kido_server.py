"""The real Kido service for playground.e2e.test.ts, with a scripted model: no AI account, cost or randomness.

Usage: python kido_server.py PORT RESULTS_DIR EDITS_JSON     (needs `pip install kido-cli[server]` from Kido's repository)
Local clone paths are allowed here, which `kido serve` never does."""

import json
import os
import sys
import time

import uvicorn

from kido.server.app import create_app


class ScriptedModel:
    def __init__(self, edits):
        self.held = 0
        self.replies = [json.dumps({"action": "tool", "tool": "edit_file", "arguments": edit}) for edit in edits]

    def chat(self, messages, structured=False):
        # A run that is still working: until its caller cancels it, or this service is restarted without E2E_HOLD.
        if os.environ.get("E2E_HOLD") and "HOLD-THIS-RUN" in str(messages):
            time.sleep(0.5)
            self.held += 1  # Kido gives up on a model that repeats itself, so every step differs.
            return json.dumps({"action": "tool", "tool": "read_file", "arguments": {"path": f"file-{self.held}.txt"}})
        return self.replies.pop(0) if self.replies else json.dumps({"action": "final", "answer": "Upgraded lodash."})


port, results, edits = sys.argv[1:4]
app = create_app(os.environ["KIDO_SERVICE_TOKEN"], provider_factory=lambda model: ScriptedModel(json.loads(edits)),
                 allow_local_repos=True, results_dir=results)
# As `kido serve` does, but without resuming by itself: a private repository waits for its token, so Bankai must ask.
app.state.manager.recover(automatic=False)
uvicorn.run(app, host="127.0.0.1", port=int(port), log_level="warning")
