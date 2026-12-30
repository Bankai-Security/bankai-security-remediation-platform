// The runner with real Docker, on a computer that is thrown away afterwards: it needs root, changes the firewall and runs
// hostile code. Only the "app-runner" job on GitHub starts it. All apps here are made up.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  "bad/package.json": JSON.stringify({ name: "bad", private: true, scripts: { postinstall: "node escape.js" } }),
  "bad/escape.js": ESCAPE.replace("process.exit(0)", `const fs = require("fs"), child = require("child_process");
  const tries = ["touch /outside", "mount -t tmpfs none /mnt", "ls /job", "ls /var/run/docker.sock", "cat /etc/shadow"];
  console.log("user", process.getuid(), "worked", JSON.stringify(tries.filter((line) => child.spawnSync("sh", ["-c", line]).status === 0)));
  console.log("proxy", process.env.HTTPS_PROXY ? child.spawnSync("node", ["-e", 'require("http").request({host:"bankai-proxy",port:3128,method:"CONNECT",path:"example.com:443"}).on("connect",(r)=>{console.log(r.statusCode);process.exit()}).end()']).stdout.toString().trim() : "none");
  if (process.argv[2] === "serve") require("http").createServer((q, r) => r.end("x")).listen(3000); else process.exit(0)`),
  "bad/hog.js": "const all = []; setInterval(() => all.push(Buffer.alloc(200e6, 1)), 50);",
  "bad/local.js": "require('http').createServer((q, r) => r.end('x')).listen(3000, '127.0.0.1');",
};

const app = (extra: Partial<AppToRun>): AppToRun => ({ root: "bad", ecosystem: "node", version: "22", install: null, build: null, start: "node escape.js serve", port: 3000, services: [], settings: [], reads: [], ...extra });
let folder: string;
let archive: string;
const run = (apps: AppToRun[], limits: Partial<Limits> = {}): Promise<LiveRun> => runApps(machine, { archive, commitSha: "a".repeat(40), apps }, { ...LIMITS, ...limits });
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
});
