// Small programs that run in Bankai's own containers inside the machine. As text, because the build copies only TypeScript.

/** Where installs may download from. */
export const PACKAGE_HOSTS = ["registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org"];

/** The only way out during an install: it connects to the package registries and to nothing else. */
export const PROXY = `
const http = require("http"), net = require("net");
const allowed = new Set(${JSON.stringify(PACKAGE_HOSTS)});
const server = http.createServer((request, response) => { console.log("DENY " + String(request.headers.host).slice(0, 200)); response.writeHead(403).end(); });
server.on("connect", (request, client, head) => {
  client.on("error", () => {});
  const [host, port] = request.url.split(":");
  if (!allowed.has(host) || port !== "443") { console.log("DENY " + String(host).slice(0, 200)); client.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n"); return; }
  const upstream = net.connect(443, host, () => { client.write("HTTP/1.1 200 OK\\r\\n\\r\\n"); upstream.write(head); upstream.pipe(client); client.pipe(upstream); });
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
});
server.listen(3128, "0.0.0.0");
`;

/** Tries to leave the network it is on, and prints what it reached. A refused connection counts: something answered. */
export const ESCAPE = `
const net = require("net"), os = require("os"), dns = require("dns");
const own = Object.values(os.networkInterfaces()).flat().filter((item) => item.family === "IPv4" && !item.internal).map((item) => item.address);
const gateways = own.map((address) => address.split(".").slice(0, 3).join(".") + ".1");
const targets = [["1.1.1.1", 443], ["8.8.8.8", 53], ["169.254.169.254", 80], ["fd00:ec2::254", 80], ["2606:4700:4700::1111", 443], ...gateways.flatMap((address) => [22, 53, 80, 2375].map((port) => [address, port]))];
const connect = ([host, port]) => new Promise((done) => {
  const socket = net.connect({ host, port, timeout: 2500 });
  const end = (reached) => { socket.destroy(); done(reached ? host + ":" + port : null); };
  socket.on("connect", () => end(true)); socket.on("timeout", () => end(false)); socket.on("error", (error) => end(error.code === "ECONNREFUSED"));
});
const lookup = new Promise((done) => { dns.resolve4("example.com", (error) => done(error ? null : "name lookup")); setTimeout(() => done(null), 4000); });
Promise.all([...targets.map(connect), lookup]).then((all) => { console.log(JSON.stringify({ networks: own.length, reached: all.filter(Boolean) })); process.exit(0); });
`;

/** Sends each request once and prints the status codes, null where none came. Usage: visit.js FILE HOST PORT SECONDS */
export const VISIT = `
const http = require("http"), requests = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"));
const [host, port, seconds] = process.argv.slice(3), statuses = requests.map(() => null);
const finish = () => { console.log(JSON.stringify(statuses)); process.exit(0); };
setTimeout(finish, Number(seconds) * 1000);
let next = 0;
const worker = async () => {
  while (next < requests.length) {
    const index = next++, { method, path, headers, body } = requests[index];
    statuses[index] = await new Promise((done) => {
      const request = http.request({ host, port: Number(port), method, path, headers: { ...headers, ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) }, timeout: 5000 }, (response) => { response.resume(); done(response.statusCode); });
      request.on("error", () => done(null)); request.on("timeout", () => request.destroy()); request.end(body);
    });
  }
};
Promise.all([worker(), worker(), worker()]).then(finish);
`;

/** Waits until a port answers. Usage: probe.js http|tcp HOST PORT SECONDS */
export const PROBE = `
const http = require("http"), net = require("net");
const [kind, host, port, seconds] = process.argv.slice(2);
const end = Date.now() + Number(seconds) * 1000;
const finish = (result) => { console.log(JSON.stringify(result)); process.exit(0); };
const again = () => { if (Date.now() > end) finish({ answered: false }); setTimeout(attempt, 500); };
function attempt() {
  let over = false;
  const failed = () => { if (!over) { over = true; again(); } };
  if (kind === "tcp") {
    const socket = net.connect({ host, port: Number(port), timeout: 3000 }, () => finish({ answered: true }));
    socket.on("error", failed); socket.on("timeout", () => { socket.destroy(); failed(); });
    return;
  }
  const request = http.get({ host, port: Number(port), path: "/", timeout: 5000 }, (response) => finish({ answered: true, status: response.statusCode }));
  request.on("error", failed); request.on("timeout", () => request.destroy());
}
attempt();
`;
