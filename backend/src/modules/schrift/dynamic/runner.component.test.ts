// The runner with real Docker, on a computer that is thrown away afterwards: it needs root, changes the firewall and runs
// hostile code. Only the "app-runner" job on GitHub starts it. All apps here are made up.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ESCAPE } from "./guest-scripts.js";
import type { Machine } from "./machine.js";
import { LIMITS, runApps, type Limits } from "./runner.js";
import type { AppToRun, LiveRun } from "./types.js";

const root = (command: string, seconds: number, input?: string) => new Promise<{ code: number; output: string }>((resolve, reject) => {
  const child = spawn("sudo", ["-n", "sh", "-c", command], { stdio: ["pipe", "pipe", "pipe"], timeout: seconds * 1000 });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-64_000); });
  child.on("error", reject);
  child.on("close", (code) => (code === null ? reject(new Error(`No answer in time: ${command.slice(0, 200)}`)) : resolve({ code, output })));
  child.stdin.end(input ?? "");
});
const machine: Machine = {
  run: (command, seconds) => root(command, seconds),
  write: async (path, text) => { expect((await root(`cat > ${path}`, 20, text)).code).toBe(0); },
  read: async (path) => { expect((await root(`cp ${path} ${folder}/read && chmod a+r ${folder}/read`, 20)).code).toBe(0); return await readFile(join(folder, "read"), "utf8"); },
  upload: async (path, file) => { expect((await root(`cp ${file} ${path}`, 20)).code).toBe(0); },
};

const FILES: Record<string, string> = {
  "shop/package.json": JSON.stringify({ name: "shop", private: true, scripts: { start: "node server.js", build: "node -e \"require('fs').writeFileSync('built.txt','yes')\"" }, dependencies: { express: "4.21.2", pg: "8.13.1" } }),
  "shop/server.js": `
const app = require("express")(), { Client } = require("pg");
app.get("/", async (request, response) => {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect(); const { rows } = await client.query("select 40 + 2 as answer"); await client.end();
  console.log("answer", rows[0].answer, require("fs").readFileSync("built.txt", "utf8"), process.env.GREETING);
  response.status(201).send("ok");
});
app.listen(process.env.PORT, "0.0.0.0");`,
  "reports/requirements.txt": "Flask==3.0.3\n",
  "reports/app.py": "import sqlite3\nfrom flask import Flask\napp = Flask(__name__)\n@app.get('/')\ndef home():\n    db = sqlite3.connect('local.db')\n    db.execute('create table if not exists t (a)')\n    db.commit()\n    return 'ok'\n",
  // An account exists only after a sign-up. Behind the login is a weakness. "/me" falls over without a login, and a body that is
  // not JSON fails at every address. "/remember" repeats what it gets in a header, however long it is.
  "members/server.js": `
const http = require("http"), accounts = {}, sessions = new Set();
http.createServer((request, response) => {
  const url = new URL(request.url, "http://x"), page = (status, text) => { response.writeHead(status, { "Content-Type": "text/html" }); response.end("<html><body>" + text + "</body></html>"); };
  let body = ""; request.on("data", (part) => { body += part; });
  request.on("end", () => {
    const form = new URLSearchParams(body), user = form.get("user"), password = form.get("password");
    if (url.pathname === "/signup" && request.method === "POST") { if (user && password) accounts[user] = password; return page(201, "Created"); }
    if (url.pathname === "/login" && request.method === "POST") {
      if (!user || accounts[user] !== password) return page(401, "No");
      const id = String(Math.random()).slice(2); sessions.add(id); response.setHeader("Set-Cookie", "sid=" + id); return page(200, "Hello");
    }
    const id = /sid=(\\d+)/.exec(request.headers.cookie || "")?.[1];
    if (/json/.test(request.headers["content-type"]) && body && !/^\\s*[{[]/.test(body)) return page(500, "Unreadable");
    if (url.pathname === "/remember" && request.method === "POST") {
      if (!sessions.has(id)) return page(401, "Log in");
      let name = ""; try { name = String(JSON.parse(body).name); } catch {}
      response.setHeader("X-Name", encodeURIComponent(name.toWellFormed())); return page(200, "Remembered");
    }
    if (url.pathname === "/me") return sessions.has(id) ? page(200, "You") : page(500, "No session");
    if (url.pathname === "/logout") { sessions.clear(); return page(200, "Bye"); }
    if (url.pathname === "/mine") return sessions.has(id) ? page(200, "For you: " + (url.searchParams.get("q") || "")) : page(401, "Log in");
    if (url.pathname === "/orders" && request.method === "POST") {
      if (!sessions.has(id)) return page(401, "Log in");
      let order; try { order = JSON.parse(body); } catch { return page(400, "No JSON"); }
      try { return page(200, order.name.toUpperCase().length + " letters"); } catch (error) { return page(500, "Crash"); }
    }
    page(url.pathname === "/" ? 200 : 404, "Home");
  });
}).listen(3000);`,
  // Describes two routes that its code hides, one of them only behind a login, and one that is gone.
  "described/server.js": `
const http = require("http"), handlers = { ["/v1/" + "greet"]: (url) => [200, "Hello " + (url.searchParams.get("name") || "")], ["/v1/" + "mine"]: (url, request) => /sid=1/.test(request.headers.cookie || "") ? [200, "You"] : [404, "Nothing"] };
http.createServer((request, response) => {
  const url = new URL(request.url, "http://x"), send = (status, text) => { response.writeHead(status, { "Content-Type": "text/html" }); response.end("<html><body>" + text + "</body></html>"); };
  let body = ""; request.on("data", (part) => { body += part; });
  request.on("end", () => {
    if (url.pathname === "/login") { const right = /made-up($|&)/.test(body); if (right) response.setHeader("Set-Cookie", "sid=1"); return send(right ? 200 : 401, "x"); }
    if (url.pathname === "/") return send(200, "Home");
    const [status, text] = handlers[url.pathname]?.(url, request) ?? [404, "Nothing"]; send(status, text);
  });
}).listen(3000);`,
  "described/docs/openapi.yaml": `
openapi: 3.0.0
servers: [{ url: "https://api.example.com/v1" }]
paths:
  /greet: { get: { parameters: [{ $ref: "#/components/parameters/Name" }] } }
  /mine: { get: {} }
  /gone: { get: {} }
components: { parameters: { Name: { name: name, in: query } } }
`,
  // The code of each route is in another file.
  "split/server.js": `
const { find, ping } = require("./work");
require("http").createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://x");
  if (pathname === "/find") return find(response);
  if (pathname === "/ping") return ping(response);
  response.statusCode = 404; response.end("no");
}).listen(3000);`,
  "split/work.js": `
exports.find = (response) => {
  response.end("found");
};
exports.ping = (response) => {
  response.end("pong");
};`,
  "flask/requirements.txt": "Flask==3.0.3\n",
  "flask/app.py": "from flask import Flask\nfrom work import find\napp = Flask(__name__)\n@app.get('/find')\ndef route():\n    return find()\n",
  "flask/work.py": "def find():\n    return 'found'\n\ndef other():\n    return 'no'\n",
  // The page's own code is weak, and asks an address that the profile does not know. "/quiet" does the same as "/", but correctly.
  "page/server.js": `
require("http").createServer((request, response) => {
  const url = new URL(request.url, "http://x"), page = (script) => { response.setHeader("Content-Type", "text/html"); response.end("<!doctype html><p id=out></p><script>" + script + "</script>"); };
  if (url.pathname === "/") return page('out.innerHTML = decodeURIComponent(location.hash.slice(1)); fetch("/data" + "?kind=1")');
  if (url.pathname === "/quiet") return page('out.textContent = decodeURIComponent(location.hash.slice(1)) + new URLSearchParams(location.search).get("q")');
  if (url.pathname === "/data") return response.end("[]");
  response.statusCode = 404; response.end();
}).listen(3000);`,
  // Falls over ("crash") or never answers ("hang") when a value is null.
  "fragile/server.js": `
require("http").createServer((request, response) => {
  let body = ""; request.on("data", (part) => { body += part; });
  request.on("end", () => {
    let order = {}; try { order = JSON.parse(body); } catch {}
    if (order && order.name === null) { if (process.argv[2] === "crash") process.exit(1); return; }
    response.end("ok");
  });
}).listen(3000);`,
  // Weak on purpose. "/safe" does the same as "/hello", but correctly.
  "weak/server.js": `
const http = require("http"), fs = require("fs"), { execSync } = require("child_process");
const escape = (text) => text.replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
http.createServer((request, response) => {
  const url = new URL(request.url, "http://x"), name = url.searchParams.get("name") || "";
  const page = (text) => { response.setHeader("Content-Type", "text/html"); response.end("<html><body>" + text + "</body></html>"); };
  if (url.pathname === "/hello") return page("Hello " + name);
  if (url.pathname === "/safe") return page("Hello " + escape(name));
  if (url.pathname === "/broken") { response.statusCode = 500; return response.end(); }
  if (url.pathname === "/admin") { response.statusCode = 401; return response.end(); }
  if (url.pathname === "/ping" && request.method === "POST") {
    let body = ""; request.on("data", (part) => { body += part; });
    request.on("end", () => { try { page(execSync("echo " + (new URLSearchParams(body).get("host") || ""), { timeout: 20000 }).toString()); } catch { response.statusCode = 500; response.end(); } });
    return;
  }
  if (url.pathname === "/") return page("Home");
  response.statusCode = 404; response.end();
}).listen(3000);`,
  "bad/package.json": JSON.stringify({ name: "bad", private: true, scripts: { postinstall: "node escape.js" } }),
  "bad/escape.js": ESCAPE.replace("process.exit(0)", `const fs = require("fs"), child = require("child_process");
  const tries = ["touch /outside", "mount -t tmpfs none /mnt", "ls /job", "ls /var/run/docker.sock", "cat /etc/shadow"];
  console.log("user", process.getuid(), "worked", JSON.stringify(tries.filter((line) => child.spawnSync("sh", ["-c", line]).status === 0)));
  console.log("proxy", process.env.HTTPS_PROXY ? child.spawnSync("node", ["-e", 'require("http").request({host:"bankai-proxy",port:3128,method:"CONNECT",path:"example.com:443"}).on("connect",(r)=>{console.log(r.statusCode);process.exit()}).end()']).stdout.toString().trim() : "none");
  if (process.argv[2] === "serve") require("http").createServer((q, r) => r.end("x")).listen(3000); else process.exit(0)`),
  "bad/hog.js": "const all = []; setInterval(() => all.push(Buffer.alloc(200e6, 1)), 50);",
  "bad/local.js": "require('http').createServer((q, r) => r.end('x')).listen(3000, '127.0.0.1');",
};

const app = (extra: Partial<AppToRun>): AppToRun => ({ root: "bad", ecosystem: "node", version: "22", install: null, build: null, start: "node escape.js serve", port: 3000, services: [], notAllowed: [], settings: [], reads: [], routes: [], login: null, trace: false, ...extra });
let folder: string;
let archive: string;
const run = (apps: AppToRun[], limits: Partial<Limits> = {}, test = false): Promise<LiveRun> => runApps(machine, { archive, commitSha: "a".repeat(40), apps, test }, { ...LIMITS, ...limits });
const clean = async () => { await root("docker ps -aq --filter label=bankai | xargs -r docker rm -fv; docker network rm bankai-out; nft delete table inet bankai; rm -rf /job", 60); };

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "bankai-runner-"));
  for (const [name, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(folder, "repo", name)), { recursive: true });
    await writeFile(join(folder, "repo", name), text);
  }
  archive = join(folder, "repo.tar.gz");
  expect((await root(`tar -czf ${archive} -C ${folder} repo`, 20)).code).toBe(0);
  await clean();
});
afterAll(async () => { await clean(); await rm(folder, { recursive: true, force: true }); });

describe("the runner with real Docker", () => {
  it("launches and ends two apps, one with a database, and leaves nothing behind", async () => {
    const { apps } = await run([
      app({ root: "shop", install: "npm install", build: "npm run build", start: "npm start", port: 8080, services: ["PostgreSQL"], reads: ["DATABASE_URL", "PORT"], settings: [{ name: "GREETING", value: "it's $HOME" }] }),
      app({ root: "reports", ecosystem: "python", version: "3.12", install: "pip install -r requirements.txt", start: "flask --app app:app run --host 0.0.0.0 --port 5000", port: 5000 }),
    ]);
    expect(apps, JSON.stringify(apps, null, 1)).toMatchObject([{ outcome: "ran", httpStatus: 201, filledIn: ["DATABASE_URL", "PORT"] }, { outcome: "ran", httpStatus: 200 }]);
    expect(apps[0]!.log).toContain("answer 42 yes it's $HOME");
    expect((await root("docker ps -aq --filter label=bankai; docker network ls -q --filter name=bankai-app --filter name=bankai-install; ls /job/app 2>/dev/null", 20)).output).toBe("");
    await clean();
  });

  it("gives hostile code no way out, neither while it installs nor while it runs", async () => {
    // First, that the check can see an open network at all.
    await root(`mkdir -p /job/open && cat > /job/open/escape.js`, 20, ESCAPE);
    expect((await root("docker run --rm -v /job/open:/open:ro node:22-alpine node /open/escape.js", 120)).output).toContain("1.1.1.1:443");
    const { apps } = await run([app({ install: "npm install --foreground-scripts; exit 1" }), app({})]);
    expect(apps, JSON.stringify(apps, null, 1)).toMatchObject([{ outcome: "could_not_test", step: "install" }, { outcome: "ran" }]);
    for (const { log } of apps) {
      expect(log).toContain('{"networks":1,"reached":[]}');
      expect(log).toContain("user 1000 worked []");
    }
    expect(apps[0]!.log).toContain("proxy 403");
    expect(apps[0]!.reason).toContain("It asked for example.com");
    await clean();
  });

  it("stops what takes too long or too much, and says why an app cannot be tested", async () => {
    const { apps } = await run([
      app({ install: "sleep 300" }),
      app({ start: "node hog.js" }),
      app({ start: "node local.js" }),
      app({ start: "node missing.js" }),
    ], { install: 5, start: 25 });
    expect(apps.map(({ outcome, step, reason }) => [outcome, step, reason]), JSON.stringify(apps, null, 1)).toEqual([
      ["could_not_test", "install", expect.stringContaining("took longer")],
      ["could_not_test", "start", "The app used too much memory and was stopped."],
      ["could_not_test", "start", "The app listens on port 3000 only for itself. It has to listen on 0.0.0.0."],
      ["could_not_test", "start", "The app stopped by itself (exit 1)."],
    ]);
  });

  it("finds the planted weaknesses with ZAP, the same ones twice, and nothing where the code is right", async () => {
    await clean();
    const route = (method: string, path: string, line: number, name?: string, place: "query" | "body" = "query") => ({ method, path, file: "weak/server.js", line, inputs: name ? [{ name, in: place }] : [] });
    const weak = app({ root: "weak", start: "node server.js", routes: [route("GET", "/hello", 7, "name"), route("GET", "/safe", 8, "name"), route("GET", "/admin", 9), route("POST", "/ping", 10, "host", "body"), route("GET", "/gone", 11), route("GET", "/broken", 12)] });
    const { apps } = await run([weak, weak], {}, true);
    const all = JSON.stringify(apps, null, 1).slice(0, 12_000);
    for (const { test } of apps) {
      expect(test, all).toMatchObject({ status: "complete", reason: null, routes: { known: 6, answered: 4, behindLogin: 1, failing: 1 } });
      expect(test!.problems, all).toContainEqual(expect.objectContaining({ rule: "40012", severity: "High", method: "GET", path: "/hello", input: "name", file: "weak/server.js", line: 7 }));
      expect(test!.problems, all).toContainEqual(expect.objectContaining({ rule: "90020", severity: "High", method: "POST", path: "/ping", input: "host", line: 10 }));
      expect(test!.problems.filter((problem) => problem.path === "/safe" && problem.severity === "High"), all).toEqual([]);
    }
    const serious = apps.map(({ test }) => test!.problems.filter((problem) => problem.severity === "High").map((problem) => problem.fingerprint).sort());
    expect(serious[0], all).toEqual(serious[1]);
    console.log("ZAP found", apps[0]!.test!.problems.map(({ title, severity, path }) => `${severity} ${title} ${path}`), "in", apps.map((item) => item.seconds), "seconds, and Schemathesis", apps.map(({ api }) => [api!.status, api!.reason, api!.problems.map((problem) => problem.attack)]));
  });

  it("finds a weakness behind a login, and nothing there without one", async () => {
    await clean();
    const route = (method: string, path: string, line: number, inputs: AppToRun["routes"][number]["inputs"] = []) => ({ method, path, file: "members/server.js", line, inputs });
    const members = app({ root: "members", start: "node server.js", routes: [route("GET", "/mine", 1, [{ name: "q", in: "query" }]), route("GET", "/logout", 2), route("POST", "/orders", 3, [{ name: "name", in: "body" }]), route("GET", "/me", 4), route("POST", "/remember", 5, [{ name: "name", in: "body" }])] });
    const login = { path: "/login", format: "form" as const, fields: [{ name: "user", value: "tester" }, { name: "password", value: "made-up" }], passwordField: "password", signup: { path: "/signup", fields: [] } };
    const { apps } = await run([members, { ...members, login }], {}, true);
    const all = JSON.stringify(apps, null, 1).slice(0, 12_000);
    const found = apps.map(({ test }) => test!.problems.some((problem) => problem.rule === "40012" && problem.path === "/mine"));
    expect(found, all).toEqual([false, true]);
    expect(apps[0]!.test, all).toMatchObject({ login: null, routes: { behindLogin: 3, failing: 1 } });
    expect(apps[0]!.api, all).toMatchObject({ status: "failed", reason: expect.stringContaining("No known route worked") });
    expect(apps[1]!.test, all).toMatchObject({ status: "complete", login: { ok: true, opened: 4 }, routes: { behindLogin: 0, failing: 0 } });
    expect(apps[1]!.api, all).toMatchObject({ status: "complete", reason: null, routes: { known: 5, tested: 4 } });
    const blamed = apps[1]!.api!.problems.map(({ path, file, line }) => [path, file, line]);
    expect(blamed, all).toHaveLength(2);
    expect(blamed, all).toEqual(expect.arrayContaining([["/orders", "members/server.js", 3], ["any address", null, null]]));
  });

  it("tests routes that only the app's own description names, when the app has them", async () => {
    await clean();
    const login = { path: "/login", format: "form" as const, fields: [{ name: "user", value: "tester" }, { name: "password", value: "made-up" }], passwordField: "password", signup: null };
    const { apps } = await run([app({ root: "described", start: "node server.js", login })], {}, true);
    const all = JSON.stringify(apps, null, 1).slice(0, 12_000);
    expect(apps[0]!.described, all).toEqual({ from: ["docs/openapi.yaml"], unreadable: [], added: 2, unconfirmed: 1, cut: false });
    expect(apps[0]!.test!.routes, all).toMatchObject({ known: 2, answered: 2 });
    expect(apps[0]!.test!.problems, all).toContainEqual(expect.objectContaining({ rule: "40012", path: "/v1/greet", input: "name", file: null }));
  });

  it("finds a weakness that only runs in the browser, the same one twice, and a route that only a page uses", async () => {
    await clean();
    const page = app({ root: "page", start: "node server.js", routes: [{ method: "GET", path: "/quiet", file: "page/server.js", line: 5, inputs: [{ name: "q", in: "query" }] }] });
    const { apps } = await run([page, page], {}, true);
    const all = JSON.stringify(apps, null, 1).slice(0, 12_000);
    for (const { browser, test } of apps) {
      expect(browser, all).toMatchObject({ status: "complete", reason: null, pages: 2, added: 1 });
      expect(browser!.problems.map(({ path, input }) => [path, input]), all).toEqual([["/", "the part after #"]]);
      expect(test!.routes.known, all).toBe(2);
    }
    expect(apps[0]!.browser!.problems[0]!.fingerprint).toBe(apps[1]!.browser!.problems[0]!.fingerprint);
  });

  it("records which code answers a route, also in another file, for Node.js and Python", async () => {
    await clean();
    const route = (path: string, file: string) => ({ method: "GET", path, file, line: 1, inputs: [] });
    const { apps } = await run([
      app({ root: "split", start: "npm exec -c 'node server.js'", trace: true, routes: [route("/find", "server.js"), route("/ping", "server.js"), route("/gone", "server.js")] }),
      app({ root: "flask", ecosystem: "python", version: "3.12", install: "pip install -r requirements.txt", start: "flask --app app:app run --host 0.0.0.0 --port 5000", port: 5000, trace: true, routes: [route("/find", "app.py")] }),
    ], { total: 60 * 60 }, true);
    const all = JSON.stringify(apps.map(({ outcome, reason, trace }) => ({ outcome, reason, trace })), null, 1).slice(0, 12_000);
    const linesOf = (index: number, path: string, file: string) => apps[index]!.trace!.routes.find((item) => item.path === path)?.code.find((item) => item.file === file)?.lines.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, at) => from + at));
    expect(apps.map(({ trace }) => trace!.status), all).toEqual(["complete", "complete"]);
    expect(apps[0]!.trace!.routes.map(({ path }) => path), all).toEqual(["/find", "/ping"]);
    expect(linesOf(0, "/find", "split/work.js"), all).toContain(3);
    expect(linesOf(0, "/find", "split/work.js"), all).not.toContain(6);
    expect(linesOf(0, "/ping", "split/work.js"), all).toContain(6);
    expect(linesOf(1, "/find", "flask/work.py"), all).toEqual([2]);
  });

  it("does not call unexpected values a complete test when the app fell over or time ran out", async () => {
    await clean();
    const fragile = (how: string) => app({ root: "fragile", start: `node server.js ${how}`, routes: ["/a", "/b", "/c", "/d", "/e", "/f"].map((path, line) => ({ method: "POST", path, file: "fragile/server.js", line, inputs: [{ name: "name", in: "body" as const }] })) });
    const { apps } = await run([fragile("crash"), fragile("hang")], { api: 60 }, true);
    const all = JSON.stringify(apps, null, 1).slice(0, 12_000);
    expect(apps.map(({ api }) => [api!.status, api!.reason]), all).toEqual([["partial", "The app stopped during the test."], ["partial", expect.stringMatching(/ran out of time|got no answer within 5 seconds: POST \/[a-f]/)]]);
  });
});
