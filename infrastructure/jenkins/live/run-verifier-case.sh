#!/usr/bin/env bash
# Run the real verifier in the agent container against a real kind cluster.
# Usage: run-verifier-case.sh <case-name> <image-tag> [expected-digest-override] [extra -e args...]
set -euo pipefail
export MSYS_NO_PATHCONV=1  # Git Bash on Windows: keep container paths as written
case_name=$1 tag=$2 override=${3:-}; shift 3 || shift $#
here=$(cd "$(dirname "$0")" && pwd)
sha=${LIVE_SHA:-1111111111111111111111111111111111111111}
digest=$(docker exec bankai-agent sh -c "skopeo inspect --raw docker://registry:5000/app:$tag | sha256sum | cut -d' ' -f1")
digest="sha256:$digest"
expected=${override:-$digest}
docker exec bankai-agent mkdir -p "/work/$case_name"
MSYS_NO_PATHCONV=1 src="$here/../verify-deployment.py"; command -v cygpath >/dev/null && src=$(cygpath -w "$src")
MSYS_NO_PATHCONV=1 docker cp "$src" "bankai-agent:/work/$case_name/verify-deployment.py" >/dev/null
set +e
MSYS_NO_PATHCONV=1 docker exec -w "/work/$case_name" \
  -e BANKAI_COMMIT_SHA="$sha" -e BANKAI_ARTIFACT_DIGEST="$expected" -e BANKAI_ARTIFACT_URI="registry:5000/app@$digest" \
  -e BANKAI_REPOSITORY=owner/app -e BANKAI_RUN_ID=aaaaaaaa-0000-4000-8000-000000000001 -e BANKAI_ENVIRONMENT=review \
  -e BANKAI_PULL_REQUEST=1 -e BANKAI_CONTAINER_PORT=8080 -e JENKINS_URL=https://ci.example \
  -e BANKAI_CI_BUILD_URL=https://ci.example/job/PR-1/1/ -e BUILD_URL="live/$case_name/$(date +%s)" "$@" \
  bankai-agent python3 verify-deployment.py
code=$?
set -e
echo "exit=$code"
MSYS_NO_PATHCONV=1 docker exec "bankai-agent" cat "/work/$case_name/bankai-verification.json"
