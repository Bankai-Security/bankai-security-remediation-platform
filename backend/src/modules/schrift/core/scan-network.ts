// What a scan may reach on the network. The scan's user can only talk to a proxy on its own machine, and the proxy only
// connects to the places that the scanners get their data from. It notes what it refused, so that a gap is never hidden.
import { createServer, type Server } from "node:http";
import { connect } from "node:net";

export const SCAN_PROXY_PORT = 3128;

/** Names must match exactly, and only for HTTPS. */
export const SCAN_HOSTS: ReadonlySet<string> = new Set([
  "mirror.gcr.io", "ghcr.io", "pkg-containers.githubusercontent.com", // Trivy's database and checks
  "registry.npmjs.org", // npm audit
  "pypi.org", "files.pythonhosted.org", // pip and pip-audit
  "api.osv.dev", "api.deps.dev", // OSV-Scanner, and pip-audit when PyPI does not answer
  "repo.maven.apache.org", "repo1.maven.org", "maven-central.storage-download.googleapis.com", // parents and dependencies of a pom.xml
]);

/** Drops everything the scan's user sends, except to the proxy. That includes names it would look up. */
export const scanFirewall = (uid: number): string => `table inet bankai {
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid ${uid} ip daddr 127.0.0.1 tcp dport ${SCAN_PROXY_PORT} accept
    meta skuid ${uid} drop
  }
}
`;

const SCANNER_OF: Record<string, string> = { npm: "npm-audit", pip: "pip-audit", "osv-scanner": "osv" };
export const scannerOf = (command: string): string => SCANNER_OF[command] ?? command;

/** Settings that send a scanner's requests to the proxy. The user name only says which scanner asks. */
export function proxySettings(command: string, address = process.env.BANKAI_SCAN_PROXY): Record<string, string> {
  if (!address) return {};
  const proxy = `http://${scannerOf(command)}:scan@${address}`;
  return {
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
    // These also win over an .npmrc in the repository. npm ignores a setting that is empty.
    ...(command === "npm" ? { NPM_CONFIG_PROXY: proxy, NPM_CONFIG_HTTPS_PROXY: proxy, NPM_CONFIG_NOPROXY: "localhost" } : {}),
  };
}

const MAX_HOSTS = 20;
export type Refused = Record<string, string[]>;

/** The proxy, and what it has refused so far for each scanner. */
export function scanProxy(allowed: ReadonlySet<string> = SCAN_HOSTS): { server: Server; refused: Refused } {
  // Without a prototype: the names come from the scan.
  const refused = Object.create(null) as Refused;
  const refuse = (authorization: string | undefined, host: string) => {
    const user = Buffer.from(authorization?.replace(/^Basic /i, "") ?? "", "base64").toString().split(":")[0]!;
    const scanner = /^[a-z-]{1,20}$/.test(user) ? user : "unknown";
    const hosts = refused[scanner] ??= [];
    const name = /^[a-z0-9.-]{1,253}$/i.test(host) ? host.toLowerCase() : "an unreadable address";
    if (hosts.length < MAX_HOSTS && !hosts.includes(name)) hosts.push(name);
  };
  const server = createServer((request, response) => {
    let host = "";
    try { host = new URL(request.url ?? "").hostname; } catch { /* Not a request for a proxy. */ }
    refuse(request.headers["proxy-authorization"], host);
    response.writeHead(403).end();
  });
  server.on("connect", (request, client, head) => {
    client.on("error", () => undefined);
    const [host = "", port] = (request.url ?? "").split(":");
    if (!allowed.has(host) || port !== "443") {
      refuse(request.headers["proxy-authorization"], host);
      client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const upstream = connect(443, host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  return { server, refused };
}
