// The first thing that runs in a scan's sandbox, as root. It limits the network, then starts the scan as another user.
// If the network cannot be limited, there is no scan. It prints what the scan was refused, as one line of JSON.
// Usage: node scan-guard.js SECONDS OWNER/REPO COMMIT ARCHIVE RESULT
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { SCAN_PROXY_PORT, scanFirewall, scanProxy } from "./scan-network.js";

const SCAN_USER = 10001;
const PROXY_USER = 10002;

const [limit, ...job] = process.argv.slice(2);
if (!limit || job.length !== 4) throw new Error("Usage: scan-guard.js SECONDS OWNER/REPO COMMIT ARCHIVE RESULT");
const stop = (reason: string): never => { console.error(`The scan's network could not be limited: ${reason}`); process.exit(1); };
if (process.getuid?.() !== 0) stop("the sandbox does not start commands as root.");
try {
  // As an argument: some versions of nft refuse to read rules from a pipe.
  execFileSync("nft", [scanFirewall(SCAN_USER)], { stdio: ["ignore", "ignore", "pipe"] });
  if (!execFileSync("nft", ["list", "table", "inet", "bankai"], { encoding: "utf8" }).includes(`skuid ${SCAN_USER} drop`)) stop("the rule is missing.");
} catch (error) { stop(error instanceof Error ? error.message : "unknown"); }

const { server, refused } = scanProxy();
server.listen(SCAN_PROXY_PORT, "127.0.0.1");
await once(server, "listening");
const scan = spawn("timeout", ["-s", "KILL", limit, process.execPath, fileURLToPath(new URL("./scan-job.js", import.meta.url)), ...job], {
  uid: SCAN_USER, gid: SCAN_USER, stdio: ["ignore", "ignore", "inherit"],
  env: { ...process.env, HOME: "/home/bankai", BANKAI_SCAN_PROXY: `127.0.0.1:${SCAN_PROXY_PORT}` },
});
const ended = once(scan, "exit") as Promise<[number | null]>;
// The proxy needs no rights either.
process.setgroups?.([]); process.setgid?.(PROXY_USER); process.setuid?.(PROXY_USER);
const [code] = await ended;
process.stdout.write(`${JSON.stringify({ refused })}\n`, () => process.exit(code ?? 137));
