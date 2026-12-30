#!/usr/bin/env bash
# Scans a Maven project while Maven Central refuses to answer, as it does when a computer asks too much. With the copy of
# Maven Central the scan must find the same; without it the scan must still end, and say what it did not check.
# Usage: scan-maven.sh IMAGE
set -euo pipefail
export MSYS_NO_PATHCONV=1
image=$1
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sha=$(printf 'a%.0s' {1..40})
central=repo.maven.apache.org
copy=maven-central.storage-download.googleapis.com
cd "$work"
mkdir repo
# commons-text comes with commons-lang3, which only a Maven server lists.
echo '<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>shop</artifactId><version>1</version><dependencies><dependency><groupId>org.apache.commons</groupId><artifactId>commons-text</artifactId><version>1.9</version></dependency></dependencies></project>' > repo/pom.xml
printf 'FROM ubuntu:latest\nRUN apt-get install curl\n' > repo/Dockerfile
tar -czf repo.tar.gz repo
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout key.pem -out cert.pem -subj "/CN=$central" -addext "subjectAltName=DNS:$central,DNS:$copy" 2>/dev/null
cat > refuse.js <<'E2'
const fs = require("fs");
require("https").createServer({ key: fs.readFileSync("/m/key.pem"), cert: fs.readFileSync("/m/cert.pem") }, (request, response) => {
  fs.appendFileSync("/tmp/asked", `${request.headers.host}\n`);
  response.writeHead(429, { "Retry-After": "1800" }).end();
}).listen(443, "127.0.0.1");
E2
chmod -R a+rX .

# scan NAME [docker options]
scan() {
  local name=$1; shift
  docker run --rm -v "$work:/m:ro" "$@" "$image" sh -c "
    node /m/refuse.js & sleep 1
    cat /etc/ssl/certs/ca-certificates.crt /m/cert.pem > /tmp/ca.pem; touch /tmp/asked
    SSL_CERT_FILE=/tmp/ca.pem node /app/dist/modules/schrift/core/scan-job.js acme/shop $sha /m/repo.tar.gz /tmp/result.json >/tmp/log || { cat /tmp/log >&2; exit 1; }
    node -e 'const fs = require(\"fs\"); console.log(JSON.stringify({ asked: [...new Set(fs.readFileSync(\"/tmp/asked\", \"utf8\").trim().split(\"\\n\"))].sort().join(), scan: JSON.parse(fs.readFileSync(\"/tmp/result.json\", \"utf8\")) }))'" > "$name.json"
}
scan normal & a=$!
scan copy --add-host "$central:127.0.0.1" & b=$!
scan neither --add-host "$central:127.0.0.1" --add-host "$copy:127.0.0.1" & c=$!
failed=""
wait $a || failed+=" normal"; wait $b || failed+=" copy"; wait $c || failed+=" neither"
[ -z "$failed" ] || { echo "These did not finish:$failed"; exit 1; }

node - "$work" "$central" "$copy" <<'E2'
const [, , work, central, copy] = process.argv;
const problems = [];
const expect = (ok, text) => { if (!ok) problems.push(text); };
const read = (name) => {
  const { asked, scan } = JSON.parse(require("fs").readFileSync(`${work}/${name}.json`, "utf8"));
  const run = scan.scanners.find((item) => item.scanner === "trivy");
  const found = [...new Set(scan.findings.filter((item) => item.findingType === "trivy").map((item) => `${item.filePath} ${item.component ?? ""} ${item.cves ?? item.externalId}`))].sort();
  console.log(name, { refusedBy: asked, status: run.status, reason: run.reason, unreached: run.unreached, found });
  return { asked, run, found };
};
const [normal, fallback, neither] = ["normal", "copy", "neither"].map(read);
expect(normal.asked === "" && normal.run.status === "complete" && !normal.run.reason, "the normal scan was not complete");
expect(normal.found.some((item) => item.startsWith("pom.xml") && item.includes("commons-lang3")), "the normal scan did not find the package that only a Maven server lists");
expect(fallback.asked === central, "Maven Central was not asked first");
expect(fallback.run.status === "complete" && !fallback.run.reason, "the scan with the copy was not complete");
expect(JSON.stringify(fallback.found) === JSON.stringify(normal.found), "the scan with the copy found something else");
expect(neither.asked === [central, copy].sort().join(), "not both servers were asked");
expect(neither.run.status === "complete" && neither.run.reason?.includes("refused to answer") && neither.run.unreached?.length === 1, "the scan without a server did not say what it left out");
expect(neither.found.some((item) => item.startsWith("Dockerfile")) && neither.found.some((item) => item.includes("commons-text")), "the scan without a server lost findings that need none");
if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
E2
