import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { FAILURES, LOGIN, VISIT } from "./guest-scripts.js";
import type { LoginSetup } from "./types.js";

type Handler = (request: IncomingMessage, response: ServerResponse, body: string) => void;

/** Runs one of the machine's scripts against a small server. */
async function runScript(script: string, input: unknown, handler: Handler, ...rest: string[]) {
  const folder = await mkdtemp(join(tmpdir(), "bankai-script-"));
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part: Buffer) => { body += part.toString(); });
    request.on("end", () => handler(request, response, body));
  }).listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    await writeFile(join(folder, "script.js"), script);
    await writeFile(join(folder, "input.json"), JSON.stringify(input));
    const { stdout } = await promisify(execFile)(process.execPath, [join(folder, "script.js"), join(folder, "input.json"), "127.0.0.1", String((server.address() as AddressInfo).port), ...rest]);
    return JSON.parse(stdout);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(folder, { recursive: true, force: true });
  }
}
const setup = (extra: Partial<LoginSetup> = {}): LoginSetup => ({ path: "/login", format: "json", fields: [{ name: "email", value: "a@example.com" }, { name: "password", value: "made-up" }], passwordField: "password", signup: null, ...extra });
const login = (extra: Partial<LoginSetup>, handler: Handler) => runScript(LOGIN, setup(extra), handler);

describe("signing in", () => {
  it("creates the account first, and finds the token in the answer", async () => {
    const accounts = new Map<string, string>();
    const result = await login({ signup: { path: "/signup", fields: [{ name: "name", value: "Test" }] } }, (request, response, body) => {
      const { email, password, name } = JSON.parse(body) as Record<string, string>;
      if (request.url === "/signup" && name === "Test") { accounts.set(email!, password!); response.statusCode = 201; return response.end(); }
      response.statusCode = accounts.get(email!) === password ? 200 : 401;
      response.end(JSON.stringify(response.statusCode === 200 ? { data: { accessToken: "abcdef123456" } } : {}));
    });
    expect(result).toEqual({ signup: 201, login: 200, ok: true, headers: { Authorization: "Bearer abcdef123456" } });
  });

  it("sends a form with its hidden fields, and keeps the cookies", async () => {
    const result = await login({ format: "form" }, (request, response, body) => {
      if (request.method === "GET") {
        response.setHeader("Set-Cookie", "csrf=c1; Path=/; HttpOnly");
        return response.end('<form><input name="_token" type="hidden" value="t&amp;1"><input name="email"></form>');
      }
      const form = new URLSearchParams(body);
      const right = form.get("_token") === "t&1" && request.headers.cookie === "csrf=c1" && form.get("password") === "made-up";
      if (right) response.setHeader("Set-Cookie", ["session=s1; HttpOnly", "old=; Max-Age=0"]);
      response.writeHead(302, { Location: right ? "/home" : "/login" }).end();
    });
    expect(result).toEqual({ signup: null, login: 302, ok: true, headers: { Cookie: "csrf=c1; session=s1" } });
  });

  it.each<[string, Handler, string]>([
    ["the login refuses", (_request, response) => { response.writeHead(401).end(); }, "refused"],
    ["nothing holds a session", (_request, response) => { response.end("welcome"); }, "no session"],
    ["a wrong password gets the same answer", (_request, response) => { response.setHeader("Set-Cookie", "visitor=1"); response.end("Wrong password"); }, "unproven"],
  ])("does not claim success when %s", async (_name, handler, why) => {
    expect(await login({}, handler)).toMatchObject({ ok: false, why });
  });
});

it("reads a redirect to the login page as a refusal, and no other redirect", async () => {
  const get = (path: string) => ({ method: "GET", path, headers: {}, body: "" });
  const statuses = await runScript(VISIT, [get("/a"), get("/b"), get("/c")], (request, response) => {
    response.writeHead(request.url === "/c" ? 200 : 302, { Location: request.url === "/a" ? "/users/sign_in?next=/a" : "/blogging" }).end();
  }, "20");
  expect(statuses).toEqual([401, 302, 200]);
});

describe("reading Schemathesis's record", () => {
  it("keeps each server error once and the routes without an answer, and says when a line is broken", async () => {
    const base64 = (text: string) => ({ $base64: Buffer.from(text).toString("base64") });
    const answered = (body: string, status: number) => ({ request: { method: "POST", uri: "http://app/a", headers: { "Content-Type": ["application/json"] }, body: base64(body) }, response: { status_code: status, content: base64("Crash") } });
    const scenario = { ScenarioFinished: { recorder: { label: "POST /a/{p1}", interactions: { a: answered("1", 500), b: answered("2", 200), c: answered("3", 503), d: answered("1", 500), e: { ...answered("4", 500), response: null } } } } };
    const folder = await mkdtemp(join(tmpdir(), "bankai-script-"));
    const read = async (...lines: string[]) => {
      await writeFile(join(folder, "script.js"), FAILURES);
      await writeFile(join(folder, "record"), lines.join("\n"));
      return JSON.parse((await promisify(execFile)(process.execPath, [join(folder, "script.js"), join(folder, "record")])).stdout);
    };
    try {
      const failure = (body: string, status: number) => ({ method: "POST", path: "/a/{p1}", url: "http://app/a", contentType: "application/json", body, status, answer: "Crash" });
      const long = JSON.stringify({ NonFatalError: { label: "GET /c", value: { type: "ConnectionError", message: "('Connection aborted.', LineTooLong('got more than'))" } } });
      const silent = JSON.stringify({ NonFatalError: { label: "GET /b", value: { type: "ReadTimeout", message: "from the app" } } });
      expect(await read('{"Initialize":{}}', silent, long, JSON.stringify(scenario), "")).toEqual({ cut: false, errors: [{ label: "GET /b", type: "ReadTimeout" }, { label: "GET /c", type: "LineTooLong" }], failures: [failure("1", 500), failure("3", 503)] });
      expect(await read(JSON.stringify(scenario), '{"ScenarioFin')).toMatchObject({ cut: true, failures: [{}, {}] });
    } finally { await rm(folder, { recursive: true, force: true }); }
  });
});
