// Runs Bankai's own code against stand-ins for everything outside it: Supabase, GitHub, Kido, Jira, Redis and the
// scanners. Tests built on it replace packages and network calls only, never Bankai's own files, so they keep
// checking the same behaviour when those files move. See docs/architecture/BASELINE.md.
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { vi } from "vitest";

export type Row = Record<string, any>;
const realFetch = globalThis.fetch;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// --- Redis and BullMQ -------------------------------------------------------------------------------------------

export const jobs: Array<{ queue: string; name: string; data: Row; options: Row }> = [];
export const workers: Array<{ queue: string; processor: (job: unknown) => Promise<void>; options: Row }> = [];
const idle = { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 };

export const bullmqFake = {
  Queue: class {
    constructor(readonly name: string) {}
    async add(name: string, data: Row, options: Row = {}) {
      jobs.push({ queue: this.name, name, data, options });
      return { id: options.jobId ?? `job-${jobs.length}` };
    }
    async getJobCounts() { return idle; }
    async getWaiting() { return []; }
    async getJob() { return undefined; }
  },
  Worker: class extends EventEmitter {
    constructor(queue: string, processor: (job: unknown) => Promise<void>, options: Row) {
      super();
      workers.push({ queue, processor, options });
    }
  },
};
export const ioredisFake = { Redis: class { async ping() { return "PONG"; } } };

// --- Arcjet: allows every request --------------------------------------------------------------------------------

const allowed = { isErrored: () => false, isDenied: () => false, results: [] };
export const arcjetFake = {
  default: () => ({ protect: async () => allowed }),
  detectBot: () => ({}), protectSignup: () => ({}), shield: () => ({}), slidingWindow: () => ({}),
};

// --- Supabase ----------------------------------------------------------------------------------------------------

/** In-memory tables. A row holds its embedded rows (`findings`, `tickets`, ...) under the embed's own name. */
export const tables: Record<string, Row[]> = {};
export const rpcs: Record<string, (args: Row) => unknown> = {};
/** Access token to user. */
export const users: Record<string, Row> = {};
export const passwords: Record<string, { password: string; token: string }> = {};
export const table = (name: string): Row[] => (tables[name] ??= []);

const UNIQUE: Record<string, string[]> = { scans: ["project_id", "event_key"], findings: ["project_id", "fingerprint"] };
const RESERVED = new Set(["select", "order", "limit", "offset", "on_conflict", "columns"]);

function matches(row: Row, column: string, condition: string): boolean {
  const [, negated, operator, raw] = /^(not\.)?([a-z]+)\.(.*)$/s.exec(condition) ?? [];
  const value = row[column];
  let result: boolean;
  if (operator === "eq") result = value != null && String(value) === raw;
  else if (operator === "neq") result = value != null && String(value) !== raw;
  else if (operator === "is") result = raw === "null" ? value == null : String(value) === raw;
  else if (operator === "in") {
    const list = [...raw!.slice(1, -1).matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/g)].map((item) => item[1] ?? item[2]);
    result = value != null && list.includes(String(value));
  } else throw new Error(`The Supabase stand-in does not know the filter ${column}=${condition}`);
  return negated ? !result : result;
}

function supabase(url: URL, method: string, headers: Headers, body: any): Response {
  const [, area, , name, sub] = url.pathname.split("/");
  if (area === "auth") {
    if (name === "token") {
      const account = passwords[body.email];
      if (!account || account.password !== body.password) return json({ code: "invalid_credentials", error_code: "invalid_credentials", msg: "Invalid login credentials" }, 400);
      return json({ access_token: account.token, refresh_token: "refresh-1", expires_in: 3600, token_type: "bearer", user: users[account.token] });
    }
    const user = users[(headers.get("authorization") ?? "").replace("Bearer ", "")];
    if (name === "user") return user ? json(user) : json({ code: "bad_jwt", msg: "invalid JWT" }, 401);
    throw new Error(`The Supabase stand-in does not know ${method} ${url.pathname}`);
  }
  if (name === "rpc") {
    const call = rpcs[sub!];
    if (!call) throw new Error(`The Supabase stand-in does not know the function ${sub}`);
    return json(call(body ?? {}));
  }
  const rows = table(name!);
  const single = headers.get("accept")?.includes("vnd.pgrst.object") ?? false;
  const prefer = headers.get("prefer") ?? "";
  // A requested embed the row does not hold is an empty list.
  const embeds = [...(url.searchParams.get("select") ?? "").matchAll(/(\w+)\(/g)].map((item) => [item[1]!, []]);
  const reply = (all: Row[], status: number) => {
    const found = all.map((row) => ({ ...Object.fromEntries(embeds), ...row }));
    if (method !== "GET" && !prefer.includes("return=representation")) return json(null, status === 201 ? 201 : 204);
    if (!single) return json(found, status);
    return found.length === 1 ? json(found[0], status) : json({ code: "PGRST116", message: "not a single row", details: `The result contains ${found.length} rows` }, 406);
  };

  if (method === "POST") {
    const conflict = url.searchParams.get("on_conflict")?.split(",");
    const saved: Row[] = [];
    for (const input of [body].flat() as Row[]) {
      const key = conflict ?? UNIQUE[name!];
      const existing = key && rows.find((row) => key.every((column) => input[column] != null && row[column] === input[column]));
      if (existing && !conflict) return json({ code: "23505", message: "duplicate key value violates unique constraint" }, 409);
      if (existing && prefer.includes("ignore-duplicates")) continue;
      if (existing) { Object.assign(existing, input); saved.push(existing); continue; }
      const row = { id: randomUUID(), created_at: new Date().toISOString(), ...input };
      rows.push(row);
      saved.push(row);
    }
    return reply(saved, 201);
  }

  const conditions = [...url.searchParams].filter(([column]) => !RESERVED.has(column));
  if (method !== "GET" && !conditions.length) throw new Error(`${method} on every row of ${name}`);
  let found = rows.filter((row) => conditions.every(([column, condition]) => matches(row, column, condition)));
  if (method === "PATCH") for (const row of found) Object.assign(row, body);
  else if (method === "DELETE") tables[name!] = rows.filter((row) => !found.includes(row));
  else {
    const offset = Number(url.searchParams.get("offset") ?? 0);
    found = found.slice(offset, offset + Number(url.searchParams.get("limit") ?? Infinity));
  }
  if (method === "HEAD") return new Response(null, { status: 200, headers: { "content-range": `*/${found.length}` } });
  return reply(found, 200);
}

// --- GitHub ------------------------------------------------------------------------------------------------------

const sha = (text: string) => createHash("sha1").update(text).digest("hex");
export const blobSha = (content: string) => sha(`blob ${Buffer.byteLength(content)}\0${content}`);

/** One repository, just real enough to branch, commit and open pull requests. */
export class FakeRepo {
  commits: Record<string, Record<string, string>> = {};
  branches: Record<string, string> = {};
  pulls: Array<{ number: number; head: string; base: string; title: string; body: string }> = [];
  messages: string[] = [];
  /** Files with the executable bit, on every branch. */
  executable = new Set<string>();
  private trees: Record<string, Record<string, string>> = {};

  constructor(readonly name: string, files: Record<string, string>) { this.commit("main", files); }

  commit(branch: string, files: Record<string, string>): string {
    const id = sha(JSON.stringify([files, Object.keys(this.commits).length]));
    this.commits[id] = files;
    this.branches[branch] = id;
    return id;
  }
  files(branch: string): Record<string, string> { return this.commits[this.branches[branch]!]!; }

  handle(path: string, method: string, body: any): Response {
    const missing = () => json({ message: "Not Found" }, 404);
    const at = (ref: string) => this.commits[this.branches[ref] ?? ref];
    let match: RegExpExecArray | null;
    if ((match = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      const id = this.branches[match[1]!];
      return id ? json({ object: { sha: id } }) : missing();
    }
    if (path === "/git/refs" && method === "POST") {
      const branch = body.ref.replace("refs/heads/", "");
      if (this.branches[branch]) return json({ message: "Reference already exists" }, 422);
      this.branches[branch] = body.sha;
      return json({}, 201);
    }
    if ((match = /^\/git\/refs\/heads\/(.+)$/.exec(path)) && method === "PATCH") {
      this.branches[match[1]!] = body.sha;
      return json({});
    }
    if ((match = /^\/git\/trees\/(.+)$/.exec(path))) {
      const files = at(match[1]!);
      return files ? json({ tree: Object.entries(files).map(([file, content]) => ({ path: file, type: "blob", mode: this.executable.has(file) ? "100755" : "100644", sha: blobSha(content) })) }) : missing();
    }
    if (path === "/git/trees" && method === "POST") {
      const files = { ...this.trees[body.base_tree] ?? this.commits[body.base_tree.replace("tree-", "")] };
      for (const item of body.tree as Row[]) {
        if (item.sha === null) delete files[item.path];
        else files[item.path] = item.content;
        if (item.mode === "100755") this.executable.add(item.path); else this.executable.delete(item.path);
      }
      const id = `tree-${sha(JSON.stringify(files))}`;
      this.trees[id] = files;
      return json({ sha: id }, 201);
    }
    if ((match = /^\/git\/blobs\/(.+)$/.exec(path))) {
      const content = Object.values(this.commits).flatMap((files) => Object.values(files)).find((text) => blobSha(text) === match![1]);
      return content === undefined ? missing() : json({ content: Buffer.from(content).toString("base64"), encoding: "base64" });
    }
    if (path === "/git/commits" && method === "POST") {
      const id = sha(`${body.tree}${body.parents}${body.message}`);
      this.commits[id] = this.trees[body.tree]!;
      this.messages.push(body.message);
      return json({ sha: id }, 201);
    }
    if ((match = /^\/git\/commits\/(.+)$/.exec(path))) return at(match[1]!) ? json({ tree: { sha: `tree-${match[1]}` }, parents: [] }) : missing();
    if ((match = /^\/compare\/(.+)\.\.\.(.+)$/.exec(path))) {
      const [base, head] = [at(match[1]!)!, at(match[2]!)!];
      const names = [...new Set([...Object.keys(base), ...Object.keys(head)])].filter((file) => base[file] !== head[file]);
      return json({ files: names.map((filename) => ({ filename, status: "modified", sha: blobSha(head[filename] ?? "") })) });
    }
    if (path === "/pulls" && method === "POST") {
      const pull = { number: this.pulls.length + 1, ...body };
      this.pulls.push(pull);
      return json({ number: pull.number, html_url: `https://github.com/${this.name}/pull/${pull.number}`, state: "open", head: { ref: body.head, sha: this.branches[body.head] } }, 201);
    }
    if (path.startsWith("/tarball/")) return new Response("archive");
    throw new Error(`The GitHub stand-in does not know ${method} ${path}`);
  }
}

// --- The network -------------------------------------------------------------------------------------------------

export const repos: Record<string, FakeRepo> = {};
/** Other services, by origin. */
export const services: Record<string, (path: string, method: string, body: any) => Response> = {};
export const reply = json;

async function network(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  const method = init.method ?? "GET";
  const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined;
  if (url.origin === process.env.SUPABASE_URL) return supabase(url, method, new Headers(init.headers), body);
  if (url.hostname === "api.github.com") {
    if (url.pathname === "/rate_limit") return json({});
    const [, , owner, name] = url.pathname.split("/");
    const repo = repos[`${owner}/${name}`];
    if (repo) return repo.handle(decodeURIComponent(url.pathname.slice(`/repos/${owner}/${name}`.length)), method, body);
  }
  const service = services[url.origin];
  if (service) return service(url.pathname + url.search, method, body);
  throw new Error(`Unexpected network call: ${method} ${url.origin}${url.pathname}`);
}

/** Clears every stand-in and routes the network to them. Call before each test. */
export function resetWorld(): void {
  for (const store of [tables, rpcs, users, passwords, repos, services, tools.output]) for (const key of Object.keys(store)) delete (store as Row)[key];
  jobs.length = 0;
  tools.calls.length = 0;
  vi.stubGlobal("fetch", network);
}

// --- Scanners ----------------------------------------------------------------------------------------------------

/** What each scanner prints. A function gets the arguments. A missing scanner exits with an error. */
export const tools: { output: Record<string, unknown>; files: Record<string, string>; calls: Array<{ command: string; args: string[] }> } = { output: {}, files: {}, calls: [] };

export const childProcessFake = {
  // Only `tar` is started this way: it unpacks the repository.
  execFile: (_command: string, args: string[], _options: unknown, done: (error: Error | null, output?: unknown) => void) => {
    const root = args[args.indexOf("-C") + 1]!;
    Promise.all(Object.entries(tools.files).map(async ([file, content]) => {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), content);
    })).then(() => done(null, { stdout: "", stderr: "" }), done);
  },
  spawn: (command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
    setImmediate(() => {
      if (args[0] === "--version") child.stdout.emit("data", Buffer.from("1.0.0\n"));
      else {
        tools.calls.push({ command, args });
        if (!(command in tools.output)) { child.stderr.emit("data", Buffer.from("not available")); child.emit("close", 2); return; }
        child.stdout.emit("data", Buffer.from(JSON.stringify(tools.output[command])));
      }
      child.emit("close", 0);
    });
    return child;
  },
};
