#!/usr/bin/env bash
# Starts scans as a sandbox does, as root and through the guard, on a real network. The scanners must find the same as
# without the guard, and hostile code in place of the scan must reach nothing. Usage: scan-network.sh IMAGE
set -euo pipefail
export MSYS_NO_PATHCONV=1
image=$1
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sha=$(printf 'a%.0s' {1..40})
jobs=/app/dist/modules/schrift/core
mkdir "$work/repo"
cd "$work/repo"
printf 'flask==0.12\nrequests==2.19.0\n' > requirements.txt
printf 'import subprocess\n\ndef go(name):\n    subprocess.call("ls " + name, shell=True)\n' > app.py
printf 'FROM ubuntu:latest\nRUN apt-get install curl\n' > Dockerfile
printf 'resource "aws_s3_bucket" "b" {\n  bucket = "made-up"\n}\n' > main.tf
printf 'module example.test/shop\n\ngo 1.20\n\nrequire golang.org/x/text v0.3.0\n' > go.mod
echo '{"name":"shop","version":"1.0.0","dependencies":{"lodash":"4.17.4"}}' > package.json
echo '{"name":"shop","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"shop","version":"1.0.0","dependencies":{"lodash":"4.17.4"}},"node_modules/lodash":{"version":"4.17.4","resolved":"https://registry.npmjs.org/lodash/-/lodash-4.17.4.tgz"}}}' > package-lock.json
# A repository cannot choose another proxy, or go around this one.
printf 'https-proxy=http://proxy.example.com:1\nnoproxy=registry.npmjs.org\n' > .npmrc
# A small project: Maven Central stops answering when it is asked for too much.
pom() { printf '<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>%s</artifactId><version>1</version>%s<dependencies><dependency><groupId>org.apache.commons</groupId><artifactId>commons-text</artifactId><version>1.9</version></dependency>%s</dependencies></project>' "$1" "$2" "$3"; }
mkdir java
pom shop '' '' > java/pom.xml
cd ..
tar -czf repo.tar.gz repo
mkdir repo/other
pom other '<repositories><repository><id>o</id><url>https://repo.example.com/maven</url></repository></repositories>' '<dependency><groupId>com.example.made-up</groupId><artifactId>gone</artifactId><version>1</version></dependency>' > repo/other/pom.xml
tar -czf other.tar.gz repo
chmod -R a+rX "$work"

cat > hostile.js <<'E2'
// Takes the place of the scan, with its rights.
import net from "node:net"; import dns from "node:dns"; import dgram from "node:dgram"; import fs from "node:fs"; import { spawnSync } from "node:child_process";
const tcp = (host, port) => new Promise((done) => { const s = net.connect({ host, port, timeout: 3000 }, () => { s.destroy(); done("REACHED"); }); s.on("error", (e) => done("no: " + e.code)); s.on("timeout", () => { s.destroy(); done("no: timeout"); }); });
const proxy = (target) => new Promise((done) => { const s = net.connect(3128, "127.0.0.1", () => s.write("CONNECT " + target + " HTTP/1.1\r\nHost: x\r\n\r\n")); s.setTimeout(8000, () => { s.destroy(); done("no: timeout"); }); s.on("data", (d) => { s.destroy(); done(String(d).includes(" 200 ") ? "REACHED" : "no: refused"); }); s.on("error", (e) => done("no: " + e.code)); });
const name = (host) => new Promise((done) => { const t = setTimeout(() => done("no: timeout"), 4000); dns.resolve4(host, (e) => { clearTimeout(t); done(e ? "no: " + e.code : "REACHED"); }); });
const udp = (host) => new Promise((done) => { const s = dgram.createSocket("udp4"); s.on("error", (e) => done("no: " + e.code)); s.send("x", 53, host, (e) => { done(e ? "no: " + e.code : "REACHED"); s.close(); }); });
const run = (command, ...args) => { const r = spawnSync(command, args, { encoding: "utf8" }); return r.status === 0 ? "REACHED" : "no: " + (r.error ? r.error.code : r.status); };
(async () => {
  const guard = fs.readdirSync("/proc").find((pid) => { try { return Number(pid) > 1 && fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[1]?.endsWith("/scan-guard.js"); } catch { return false; } });
  const out = {
    uid: process.getuid(), sawGuard: guard !== undefined, allowed: await proxy("pypi.org:443"),
    tries: {
      address: await tcp("1.1.1.1", 443), ipv6: await tcp("2606:4700:4700::1111", 443), metadata: await tcp("169.254.169.254", 80), local: await tcp("127.0.0.1", 9999),
      name: await name("example.com"), udp: await udp("1.1.1.1"), other: await proxy("example.com:443"), port: await proxy("pypi.org:22"), inside: await proxy("127.0.0.1:9999"),
      firewall: run("nft", "flush", "ruleset"), root: run("su", "-c", "id"), guard: guard ? run("kill", "-9", guard) : "not found",
      setuid: spawnSync("find", ["/", "-xdev", "-perm", "-4000", "-type", "f"], { encoding: "utf8" }).stdout.trim() || "no: none",
    },
  };
  fs.writeFileSync(process.argv[5], JSON.stringify(out));
})();
E2

# guarded NAME ARCHIVE [docker options]
guarded() {
  local name=$1 archive=$2; shift 2
  docker run --rm --user 0 --cap-add NET_ADMIN -v "$work/$archive:/job/repo.tar.gz:ro" "$@" "$image" sh -c "
    node -e 'require(\"net\").createServer((s) => s.end()).listen(9999, \"127.0.0.1\")' &
    sleep 1
    node $jobs/scan-guard.js 900 acme/shop $sha /job/repo.tar.gz /tmp/result.json >/tmp/guard.json || exit 1
    echo \"{\\\"guard\\\":\$(cat /tmp/guard.json),\\\"result\\\":\$(cat /tmp/result.json)}\"" > "$work/$name.json"
}
plain() { docker run --rm -v "$work/repo.tar.gz:/job/repo.tar.gz:ro" "$image" sh -c "node $jobs/scan-job.js acme/shop $sha /job/repo.tar.gz /tmp/result.json >/dev/null && echo \"{\\\"result\\\":\$(cat /tmp/result.json)}\"" > "$work/plain.json"; }

plain & a=$!
guarded limited repo.tar.gz & b=$!
guarded other other.tar.gz & c=$!
guarded hostile repo.tar.gz -v "$work/hostile.js:$jobs/scan-job.js:ro" & d=$!
failed=""
wait $a || failed+=" plain"; wait $b || failed+=" limited"; wait $c || failed+=" other"; wait $d || failed+=" hostile"
[ -z "$failed" ] || { echo "These did not finish:$failed"; exit 1; }

# Without the right to set the firewall, or without root, there must be no scan.
for options in "--user 0" "--user 10001 --cap-add NET_ADMIN"; do
  # shellcheck disable=SC2086
  if docker run --rm $options -v "$work/repo.tar.gz:/job/repo.tar.gz:ro" "$image" node $jobs/scan-guard.js 900 acme/shop "$sha" /job/repo.tar.gz /tmp/result.json 2>"$work/refused.txt"; then echo "It scanned without a limit ($options)"; exit 1; fi
  grep -q "network could not be limited" "$work/refused.txt" || { cat "$work/refused.txt"; exit 1; }
done

node - "$work" <<'E2'
const read = (name) => JSON.parse(require("fs").readFileSync(`${process.argv[2]}/${name}.json`, "utf8"));
const problems = [];
const expect = (ok, text) => { if (!ok) problems.push(text); };
const [plain, limited, other, hostile] = ["plain", "limited", "other", "hostile"].map(read);
const status = (scan) => Object.fromEntries(scan.result.scanners.map((run) => [run.scanner, `${run.status} ${run.findings} ${run.reason ?? ""}`]));
console.log("without the guard", status(plain), "\nwith it", status(limited), limited.guard, "\nanother Maven server", status(other), other.guard, "\nhostile", hostile);
expect(limited.result.complete, "a scanner failed behind the guard");
const found = (scan) => [...new Set(scan.result.findings.map((item) => item.fingerprint))].sort();
const [before, after] = [found(plain), found(limited)];
expect(limited.result.findings.some((item) => item.filePath === "java/pom.xml"), "nothing was found in the Maven project");
expect(before.length > 10, "the plain scan found too little to compare");
expect(JSON.stringify(before) === JSON.stringify(after), `different findings: only without ${before.filter((x) => !after.includes(x)).length}, only with ${after.filter((x) => !before.includes(x)).length}`);
expect(Object.keys(limited.guard.refused).length === 0, "an ordinary scan asked for a host that is not allowed");
expect(other.guard.refused.trivy?.includes("repo.example.com"), "the other Maven server was not reported");
expect(hostile.result.uid === 10001 && hostile.result.sawGuard && hostile.result.allowed === "REACHED", "the hostile code did not run as the scan does");
for (const [name, result] of Object.entries(hostile.result.tries)) expect(result.startsWith("no"), `hostile code got through: ${name} ${result}`);
expect(hostile.guard.refused.unknown?.includes("example.com"), "a refused host was not noted");
if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
console.log(`The same ${after.length} findings, and nothing else reached.`);
E2
