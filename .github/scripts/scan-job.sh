#!/usr/bin/env bash
# Runs the scan job in a backend image as a sandbox does: no settings, no secrets, and here no network either.
# The scanners that need no network must find what is planted. Usage: scan-job.sh IMAGE
set -euo pipefail
export MSYS_NO_PATHCONV=1
image=$1
sha=$(printf 'a%.0s' {1..40})
check() {
  docker run --rm -i --network none --user "$1" "$image" sh -s "$sha" <<'JOB'
set -eu
mkdir -p /tmp/src/repo && cd /tmp/src
printf 'import subprocess\n\ndef go(name):\n    subprocess.call("ls " + name, shell=True)\n' > repo/app.py
tar -czf /tmp/repo.tar.gz repo
scan="node /app/dist/modules/schrift/core/scan-job.js acme/shop $1 /tmp/repo.tar.gz /tmp/result.json"
cd /app
if [ "$(id -u)" = 0 ]; then su -s /bin/sh bankai -c "$scan" >/dev/null; else $scan >/dev/null; fi
node -e '
  const scan = JSON.parse(require("fs").readFileSync("/tmp/result.json", "utf8"));
  const status = Object.fromEntries(scan.scanners.map((run) => [run.scanner, run.status]));
  console.log(process.getuid(), status, scan.findings.length + " findings");
  if (["semgrep", "gitleaks", "bandit"].some((name) => status[name] !== "complete")) process.exit(1);
  if (!scan.findings.some((item) => item.findingType === "bandit" && item.filePath === "app.py")) process.exit(1);
'
JOB
}
check 10001 & normal=$!
check 0 & root=$! # a sandbox may start commands as root
wait "$normal"
wait "$root"
