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
    // Many pages answer with a redirect to the login instead of 401.
    const toLogin = (response) => response.statusCode >= 300 && response.statusCode < 400 && /(log|sign)[-_]?in\\b/i.test(String(response.headers.location));
    const index = next++, { method, path, headers, body } = requests[index];
    statuses[index] = await new Promise((done) => {
      const request = http.request({ host, port: Number(port), method, path, headers: { ...headers, ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) }, timeout: 5000 }, (response) => { response.resume(); done(toLogin(response) ? 401 : response.statusCode); });
      request.on("error", () => done(null)); request.on("timeout", () => request.destroy()); request.end(body);
    });
  }
};
Promise.all([worker(), worker(), worker()]).then(finish);
`;

/** Signs up when asked to, signs in, and prints the headers that carry the session. A token in the answer is proof enough; a
 *  cookie is only when a wrong password gives another answer. Usage: login.js FILE HOST PORT */
export const LOGIN = `
const http = require("http"), setup = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"));
const [host, port] = process.argv.slice(3);
const finish = (result) => { console.log(JSON.stringify(result)); process.exit(0); };
setTimeout(() => finish({ ok: false, why: "timeout" }), 40000);
const cookies = (jar) => [...jar].map(([name, value]) => name + "=" + value).join("; ");
const send = (jar, method, path, type, body) => new Promise((done) => {
  const headers = { ...(jar.size ? { Cookie: cookies(jar) } : {}), ...(body ? { "Content-Type": type, "Content-Length": Buffer.byteLength(body) } : {}) };
  const request = http.request({ host, port: Number(port), method, path, headers, timeout: 10000 }, (response) => {
    let text = ""; response.setEncoding("utf8");
    response.on("data", (part) => { if (text.length < 1e6) text += part; });
    response.on("end", () => {
      let set = 0;
      for (const line of response.headers["set-cookie"] || []) {
        const match = /^([^=;\\s]+)=([^;]*)/.exec(line);
        if (match && match[2]) { jar.set(match[1], match[2]); set++; } else if (match) jar.delete(match[1]);
      }
      done({ status: response.statusCode, location: String(response.headers.location || ""), text, set });
    });
  });
  request.on("error", () => done({ status: 0, location: "", text: "", set: 0 })); request.on("timeout", () => request.destroy()); request.end(body || undefined);
});
const post = async (jar, path, fields) => {
  if (setup.format === "json") return send(jar, "POST", path, "application/json", JSON.stringify(Object.fromEntries(fields)));
  // A form may carry hidden fields, such as a CSRF token.
  const page = await send(jar, "GET", path), all = new URLSearchParams();
  for (const [tag] of page.text.matchAll(/<input[^<>]{1,2000}>/gi)) {
    const has = Object.fromEntries([...tag.matchAll(/([a-z-]+)\\s*=\\s*(?:"([^"]*)"|'([^']*)')/gi)].map((match) => [match[1].toLowerCase(), match[2] ?? match[3]]));
    if (/^hidden$/i.test(has.type || "") && has.name) all.set(has.name, (has.value || "").replace(/&amp;/g, "&"));
  }
  for (const [name, value] of fields) all.set(name, value);
  return send(jar, "POST", path, "application/x-www-form-urlencoded", all.toString());
};
const token = (value, depth) => {
  if (!value || typeof value !== "object" || depth > 4) return null;
  for (const [name, item] of Object.entries(value)) if (/^(access[-_]?token|token|jwt|id[-_]?token|auth[-_]?token|bearer)$/i.test(name) && typeof item === "string" && /^[\\x21-\\x7e]{8,6000}$/.test(item)) return item;
  for (const item of Object.values(value)) { const found = token(item, depth + 1); if (found) return found; }
  return null;
};
const tokenOf = (answer) => { try { return token(JSON.parse(answer.text), 0); } catch { return null; } };
(async () => {
  const fields = setup.fields.map(({ name, value }) => [name, value]);
  const signup = setup.signup ? (await post(new Map(), setup.signup.path, [...fields, ...setup.signup.fields.map(({ name, value }) => [name, value])])).status : null;
  const wrong = await post(new Map(), setup.path, fields.map(([name, value]) => [name, name === setup.passwordField ? value + "-wrong" : value]));
  const jar = new Map(), answer = await post(jar, setup.path, fields), bearer = tokenOf(answer);
  const worked = answer.status >= 200 && answer.status < 400, differs = answer.status !== wrong.status || answer.location !== wrong.location;
  const base = { signup, login: answer.status };
  if (!worked) return finish({ ...base, ok: false, why: "refused" });
  if (!bearer && !jar.size) return finish({ ...base, ok: false, why: "no session" });
  if (!bearer && !differs) return finish({ ...base, ok: false, why: "unproven" });
  finish({ ...base, ok: true, headers: { ...(bearer ? { Authorization: "Bearer " + bearer } : {}), ...(jar.size ? { Cookie: cookies(jar) } : {}) } });
})();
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

/** Keeps the requests that got a server error, and the routes where a request got no answer, from Schemathesis's record of all requests, which can be large. Its short
 *  report has only the first one of each route. Usage: failures.js FILE */
export const FAILURES = `
const text = (part) => Buffer.from((part && part.$base64) || "", "base64").toString("utf8");
const failures = [], errors = [], seen = new Set(); let cut = false;
const read = (line) => {
  if (!line.trim()) return;
  let event; try { event = JSON.parse(line); } catch { cut = true; return; }
  if (event.NonFatalError) { const { label, value } = event.NonFatalError; errors.push({ label: String(label), type: /LineTooLong/.test(value && value.message) ? "LineTooLong" : String(value && value.type) }); }
  const recorder = event.ScenarioFinished && event.ScenarioFinished.recorder; if (!recorder) return;
  const label = String(recorder.label), path = label.slice(label.indexOf(" ") + 1);
  for (const { request, response } of Object.values(recorder.interactions || {})) {
    if (!response || response.status_code < 500) continue;
    const type = Object.entries(request.headers || {}).find(([name]) => name.toLowerCase() === "content-type");
    const failure = { method: request.method, path, url: request.uri, contentType: type ? String(type[1][0]) : null, body: text(request.body), status: response.status_code, answer: text(response.content).slice(0, 1000) };
    const key = JSON.stringify([label, failure.url, failure.contentType, failure.body]);
    if (!seen.has(key)) { seen.add(key); failures.push(failure); }
  }
};
require("readline").createInterface({ input: require("fs").createReadStream(process.argv[2]) }).on("line", read).on("close", () => console.log(JSON.stringify({ cut, errors, failures })));
`;

/** Looks for OpenAPI and Swagger descriptions in the app's folder and at the usual addresses of the running app, and prints
 *  their routes. Python, because it runs in Schemathesis's image, which can read YAML. Usage: spec.py FOLDER HOST PORT */
export const SPEC = String.raw`
import http.client, json, os, re, signal, sys, yaml
FOLDER, HOST, PORT = sys.argv[1], sys.argv[2], int(sys.argv[3])
MAX_BYTES, MAX_ROUTES = 3_000_000, 500
ADDRESSES = ["/openapi.json", "/swagger.json", "/api-docs", "/api-docs.json", "/v3/api-docs", "/api-json", "/docs-json", "/docs/json", "/documentation/json", "/api/openapi.json",
    "/api/swagger.json", "/api/docs-json", "/api/v1/openapi.json", "/swagger/v1/swagger.json", "/openapi.yaml", "/swagger.yaml"]
NAME = re.compile(r"^(openapi|swagger|api-?docs?|api-?spec)([-_.]?[\w-]{0,20})\.(json|ya?ml)$", re.I)
SKIP = {"node_modules", ".git", "venv", ".venv", "site-packages", "vendor", "test", "tests", "__tests__", "fixtures", "examples"}
LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
documents, unreadable, cut = [], [], False

def finish(*_):
    print(json.dumps({"documents": documents, "unreadable": unreadable, "cut": cut}))
    sys.stdout.flush()
    os._exit(0)

def late(*_):
    global cut
    cut = True
    finish()

signal.signal(signal.SIGALRM, late)
signal.alarm(50)

def load(text):
    try:
        return json.loads(text)
    except ValueError:
        return yaml.load(text, Loader=LOADER)

def described(value):
    return isinstance(value, dict) and ("openapi" in value or "swagger" in value) and isinstance(value.get("paths"), dict)

def resolve(root, value, depth=0):
    while isinstance(value, dict) and isinstance(value.get("$ref"), str) and depth < 10:
        if not value["$ref"].startswith("#/"):
            return {}
        target = root
        for part in value["$ref"][2:].split("/"):
            target = target.get(part.replace("~1", "/").replace("~0", "~")) if isinstance(target, dict) else None
        value, depth = target, depth + 1
    return value if isinstance(value, dict) else {}

def properties(root, schema, depth=0):
    schema = resolve(root, schema)
    names = [str(name) for name in schema["properties"]] if isinstance(schema.get("properties"), dict) else []
    if depth < 5:
        for key in ("allOf", "oneOf", "anyOf"):
            for item in schema.get(key) if isinstance(schema.get(key), list) else []:
                names += properties(root, item, depth + 1)
    return names[:100]

def base(root):
    if isinstance(root.get("basePath"), str):
        return root["basePath"]
    servers = root.get("servers")
    url = servers[0].get("url") if isinstance(servers, list) and servers and isinstance(servers[0], dict) else None
    if not isinstance(url, str) or "{" in url:
        return ""
    return re.sub(r"^[a-z]+://[^/]*", "", url, flags=re.I)

def add(source, root):
    global cut
    routes = []
    for path, item in root["paths"].items():
        item = resolve(root, item)
        for method in ("get", "post", "put", "patch", "delete"):
            operation = item.get(method)
            if not isinstance(operation, dict):
                continue
            if len(routes) >= MAX_ROUTES:
                cut = True
                break
            query, body = [], []
            for group in (item.get("parameters"), operation.get("parameters")):
                for one in group if isinstance(group, list) else []:
                    one = resolve(root, one)
                    if one.get("in") == "query":
                        query.append(str(one.get("name")))
                    elif one.get("in") == "formData":
                        body.append(str(one.get("name")))
                    elif one.get("in") == "body":
                        body += properties(root, one.get("schema"))
            content = resolve(root, operation.get("requestBody")).get("content")
            for kind, value in content.items() if isinstance(content, dict) else []:
                if isinstance(value, dict) and re.search("json|form", str(kind)):
                    body += properties(root, value.get("schema"))
            routes.append({"method": method.upper(), "path": str(path), "query": list(dict.fromkeys(query)), "body": list(dict.fromkeys(body))})
    documents.append({"from": source, "base": base(root), "routes": routes})

def served(address):
    connection = http.client.HTTPConnection(HOST, PORT, timeout=4)
    try:
        connection.request("GET", address)
        answer = connection.getresponse()
        text = answer.read(MAX_BYTES + 1) if answer.status == 200 else b""
        # Many apps answer every address with their start page.
        return None if not text or len(text) > MAX_BYTES or text.lstrip()[:1] == b"<" else load(text)
    except Exception:
        return None
    finally:
        connection.close()

for address in ADDRESSES:
    value = served(address)
    try:
        if described(value):
            add(address, value)
            break
    except Exception:
        unreadable.append(address)

found = 0
for folder, folders, files in os.walk(FOLDER):
    depth = 0 if folder == FOLDER else os.path.relpath(folder, FOLDER).count(os.sep) + 1
    folders[:] = sorted(name for name in folders if name.lower() not in SKIP) if depth < 5 else []
    for name in sorted(files):
        full = os.path.join(folder, name)
        if not NAME.match(name) or os.path.islink(full) or not os.path.isfile(full):
            continue
        short = os.path.relpath(full, FOLDER)
        if found >= 10:
            cut = True
            break
        found += 1
        try:
            if os.path.getsize(full) > MAX_BYTES:
                raise ValueError("too large")
            with open(full, encoding="utf-8", errors="replace") as file:
                value = load(file.read())
            if described(value):
                add(short, value)
        except Exception:
            unreadable.append(short)
finish()
`;

/** Opens the app's pages in a real browser, follows their links, and notes the requests their code sends. Then it puts a harmless
 *  marker into every input it knows, and reports the ones whose marker ran as code. It clicks nothing.
 *  Usage: browse.js FILE, with { origin, paths, session, seconds }. Writes result.json beside FILE. */
export const BROWSE = String.raw`
const fs = require("fs"), path = require("path");
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "/app/node_modules/playwright-core");
const file = process.argv[2], setup = JSON.parse(fs.readFileSync(file, "utf8"));
const MAX_PAGES = 40, MAX_REQUESTS = 300, MAX_INPUTS = 60, LOGOUT = /(log|sign)[-_]?(out|off)\b/i;
const origin = new URL(setup.origin).origin, end = Date.now() + setup.seconds * 1000;
const result = { finished: false, pages: 0, silent: 0, scripts: [], requests: [], found: [], cut: false };
const save = () => fs.writeFileSync(path.join(path.dirname(file), "result.json"), JSON.stringify(result));
const finish = () => { save(); process.exit(0); };
setTimeout(finish, setup.seconds * 1000 + 5000);
const left = () => end - Date.now();
const text = (value, length) => String(value).slice(0, length);
const local = (address, base) => { try { const url = new URL(address, base || origin); return url.origin === origin ? url : null; } catch { return null; } };

const seen = new Set();
const note = (method, url, body) => {
  const key = JSON.stringify([method, url.pathname, [...url.searchParams.keys()].sort(), [...body].sort()]);
  if (seen.has(key)) return;
  if (result.requests.length >= MAX_REQUESTS) { result.cut = true; return; }
  seen.add(key);
  result.requests.push({ method, path: text(url.pathname, 300), query: [...new Set(url.searchParams.keys())].slice(0, 50).map((name) => text(name, 100)), body: [...new Set(body)].slice(0, 50).map((name) => text(name, 100)) });
};
const namesOf = (request) => {
  const body = request.postData(); if (!body) return [];
  try { const value = JSON.parse(body); return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : []; } catch {}
  return /urlencoded/.test(request.headers()["content-type"] || "") ? [...new URLSearchParams(body).keys()] : [];
};

(async () => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chromium", headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage", "--no-proxy-server"] });
  const { Authorization, Cookie } = setup.session;
  const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, ...(Authorization ? { extraHTTPHeaders: { Authorization } } : {}) });
  if (Cookie) await context.addCookies(Cookie.split("; ").map((part) => ({ name: part.slice(0, part.indexOf("=")), value: part.slice(part.indexOf("=") + 1), url: origin })));
  let marker = null, ran = false, exploring = true;
  await context.exposeBinding("bankaiMarker", (_source, value) => { if (marker !== null && value === marker) ran = true; });
  const scripts = new Set();
  await context.route("**/*", (route) => {
    const request = route.request(), url = local(request.url());
    if (!url) {
      if (/^https?:/.test(request.url())) { if (request.resourceType() === "script" && scripts.size < 20) scripts.add(text(new URL(request.url()).host, 100)); return route.abort(); }
      return route.continue();
    }
    if (LOGOUT.test(url.pathname)) return route.abort();
    if (exploring && /^(xhr|fetch)$/.test(request.resourceType())) note(request.method(), url, namesOf(request));
    return route.continue();
  });

  // Every address gets its own tab, so that nothing of the last page is left.
  const open = async (address, look) => {
    const page = await context.newPage();
    page.on("dialog", (dialog) => dialog.dismiss().catch(() => {}));
    try {
      let response = null;
      try { response = await page.goto(origin + address, { waitUntil: "load", timeout: Math.max(1, Math.min(8000, left())) }); } catch (error) {
        // A download or an empty answer is an answer, but no page.
        if (/Download is starting|ERR_ABORTED/.test(String(error))) return true;
        if (!/Timeout/i.test(String(error))) return false;
      }
      if (!response && !(await page.content().catch(() => ""))) return false;
      await page.waitForLoadState("networkidle", { timeout: Math.max(1, Math.min(2500, left())) }).catch(() => {});
      await look(page, response);
      return true;
    } catch { return false; } finally { await page.close({ runBeforeUnload: false }).catch(() => {}); }
  };

  const queue = [...new Set(["/", ...setup.paths])], known = new Set(queue), pages = [], shapes = new Map();
  const add = (url) => {
    const address = url.pathname + url.search + (/^#!?\//.test(url.hash) ? url.hash : "");
    // A list links to many pages of the same kind.
    const shape = (url.pathname + (/^#!?\//.test(url.hash) ? url.hash : "")).replace(/\/(\d+|[0-9a-f-]{16,})(?=\/|$)/gi, "/1");
    if (known.has(address) || LOGOUT.test(address) || (shapes.get(shape) || 0) >= 2) return;
    known.add(address); shapes.set(shape, (shapes.get(shape) || 0) + 1); queue.push(address);
  };
  while (queue.length && left() > 0) {
    if (pages.length >= MAX_PAGES) { result.cut = true; break; }
    const address = queue.shift();
    const answered = await open(address, async (page, response) => {
      if (response && !/html/.test(response.headers()["content-type"] || "")) return;
      const url = local(page.url()); if (!url) return;
      const seenHere = await page.evaluate(() => ({
        links: [...document.querySelectorAll("a[href]")].slice(0, 300).map((item) => item.href),
        forms: [...document.forms].slice(0, 30).map((form) => ({ action: form.getAttribute("action") || location.href, method: (form.getAttribute("method") || "get").toUpperCase(), names: [...form.elements].map((item) => item.name).filter(Boolean).slice(0, 50) })),
      }));
      pages.push({ address, status: response ? response.status() : null, names: [...new URL(origin + address).searchParams.keys(), ...url.searchParams.keys()] });
      for (const link of seenHere.links) { const to = local(link); if (to) add(to); }
      for (const form of seenHere.forms) {
        const to = local(form.action, page.url()); if (!to || LOGOUT.test(to.pathname)) continue;
        if (form.method === "POST") note("POST", to, form.names);
        else { for (const name of form.names) to.searchParams.set(name, "1"); note("GET", to, []); add(to); }
      }
    });
    if (!answered) result.silent++;
    result.pages = pages.filter((page) => page.status !== null && page.status < 400).length;
  }
  exploring = false;
  result.scripts = [...scripts];
  save();

  // The same page with other values is one page.
  const targets = new Map();
  for (const { address, status, names } of pages) {
    if (status === null || status >= 400) continue;
    const url = new URL(origin + address), key = url.pathname + (url.hash || "");
    const inputs = targets.get(key) || { url, names: new Set() };
    for (const name of names) inputs.names.add(name);
    targets.set(key, inputs);
  }
  const tries = [...targets.values()].flatMap(({ url, names }) => [...[...names].map((name) => ({ url, name })), ...(url.hash ? [] : [{ url, name: null }])]);
  if (tries.length > MAX_INPUTS) result.cut = true;
  let done = 0;
  for (const { url, name } of tries.slice(0, MAX_INPUTS)) {
    if (left() <= 0) break;
    marker = "m" + ++done; ran = false;
    const code = "\"'><img src=x onerror=bankaiMarker('" + marker + "')>", target = new URL(url);
    if (name === null) target.hash = code; else target.searchParams.set(name, code);
    // The browser writes a fragment with %3C. Pages that use it as text decode it first.
    const address = target.pathname + target.search + target.hash;
    let fromServer = false;
    await open(address, async (page, response) => {
      if (!ran) await page.waitForTimeout(250);
      if (ran && response && name !== null) fromServer = (await response.text().catch(() => "")).includes("<img src=x onerror=bankaiMarker");
    });
    if (ran) result.found.push({ path: text(url.pathname, 300), input: name === null ? null : text(name, 100), sent: text(address, 500), fromServer });
  }
  result.finished = !queue.length && done >= Math.min(tries.length, MAX_INPUTS) || (result.cut && left() > 0);
  await browser.close().catch(() => {});
  finish();
})().catch((error) => { console.error(String(error).slice(0, 500)); process.exit(1); });
`;

/** Records which lines of the repository ran. Loaded into a Node.js app by NODE_OPTIONS. When the file "ask" holds a new number, it
 *  writes the lines since the last one to "out". It uses the engine's own coverage and changes none of the app's code. */
export const RECORD_NODE = String.raw`
(() => {
  const fs = require("fs"), path = require("path"), { fileURLToPath } = require("url"), { SourceMap } = require("module");
  let thread = 0; try { thread = require("worker_threads").threadId; } catch {}
  const DIR = process.env.BANKAI_TRACE_DIR || "/trace", ROOT = process.env.BANKAI_TRACE_ROOT || "/repo";
  const inside = (file) => { const short = path.relative(ROOT, file); return short && !short.startsWith("..") && !path.isAbsolute(short) && !/(^|[\\/])node_modules[\\/]/.test(short) ? short.split(path.sep).join("/") : null; };
  const { Session } = require("inspector"), session = new Session(), scripts = new Map();
  session.connect();
  session.on("Debugger.scriptParsed", ({ params }) => {
    try { const file = params.url.startsWith("file:") ? fileURLToPath(params.url) : params.url; if (path.isAbsolute(file) && inside(file)) scripts.set(params.scriptId, { file, map: params.sourceMapURL }); } catch {}
  });
  const post = (method, params) => { let answer; session.post(method, params, (error, value) => { answer = error ? null : value; }); return answer; };
  post("Debugger.enable"); post("Debugger.setSkipAllPauses", { skip: true }); post("Profiler.enable"); post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });

  const load = (script, id) => {
    if (script.starts) return;
    const text = (post("Debugger.getScriptSource", { scriptId: id }) || {}).scriptSource || "";
    script.text = text; script.starts = [0];
    for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) script.starts.push(index + 1);
    if (!script.map || !SourceMap) return;
    try {
      const inline = /^data:[^,]*;base64,(.*)$/s.exec(script.map);
      script.source = new SourceMap(JSON.parse(inline ? Buffer.from(inline[1], "base64").toString("utf8") : fs.readFileSync(path.resolve(path.dirname(script.file), decodeURIComponent(script.map)), "utf8")));
    } catch {}
  };
  const original = (script, line, column) => {
    if (!script.source) return [script.file, line + 1];
    const entry = script.source.findEntry(line, column);
    if (!entry || typeof entry.originalSource !== "string") return null;
    const source = entry.originalSource;
    return [source.startsWith("file:") ? fileURLToPath(source) : path.resolve(path.dirname(script.file), source), entry.originalLine + 1];
  };
  const collect = () => {
    const files = {}, taken = post("Profiler.takePreciseCoverage");
    for (const { scriptId, functions } of (taken && taken.result) || []) {
      const script = scripts.get(scriptId);
      if (!script || !functions.some((item) => item.ranges[0].count > 0)) continue;
      load(script, scriptId);
      // Inner ranges come after outer ones and say it more exactly.
      const state = new Uint8Array(script.starts.length), first = script.starts.map((start) => { let at = start; while (script.text[at] === " " || script.text[at] === "\t") at++; return at; });
      const ranges = functions.flatMap((item) => item.ranges).sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
      for (const { startOffset, endOffset, count } of ranges) {
        let line = 0, high = first.length; while (line < high) { const middle = (line + high) >> 1; if (first[middle] < startOffset) line = middle + 1; else high = middle; }
        // A function that starts in the middle of a line ran on that line too.
        if (count > 0 && line > 0 && startOffset > first[line - 1]) state[line - 1] = 1;
        for (; line < first.length && first[line] < endOffset; line++) state[line] = count > 0 ? 1 : 0;
      }
      state.forEach((ran, line) => {
        if (!ran || first[line] >= script.text.length || /[\r\n]/.test(script.text[first[line]])) return;
        const place = original(script, line, first[line] - script.starts[line]), short = place && inside(place[0]);
        if (short) (files[short] = files[short] || new Set()).add(place[1]);
      });
    }
    return Object.fromEntries(Object.entries(files).map(([file, lines]) => [file, [...lines].sort((a, b) => a - b)]));
  };
  let last = -1;
  const look = () => {
    let asked; try { asked = Number(fs.readFileSync(path.join(DIR, "ask"), "utf8")); } catch { return; }
    if (!(asked > last)) return;
    last = asked;
    try { const name = path.join(DIR, "out", process.pid + "-" + thread + "-" + asked); fs.writeFileSync(name + ".part", JSON.stringify(collect())); fs.renameSync(name + ".part", name + ".json"); } catch {}
  };
  setInterval(look, 15).unref();
})();
`;

/** The same for Python, loaded as "sitecustomize" by PYTHONPATH. */
export const RECORD_PYTHON = String.raw`
def _bankai():
    import json, os, sys, threading, time
    folder, root = os.environ.get("BANKAI_TRACE_DIR", "/trace"), os.path.abspath(os.environ.get("BANKAI_TRACE_ROOT", "/repo")) + os.sep
    names, state = {}, {"lines": set(), "last": -1}

    def short(name):
        if name not in names:
            full = os.path.abspath(name)
            names[name] = full[len(root):].replace(os.sep, "/") if full.startswith(root) and "site-packages" not in full and not name.startswith("<") else None
        return names[name]

    def lines(frame, event, _argument):
        if event == "line":
            state["lines"].add((names[frame.f_code.co_filename], frame.f_lineno))
        return lines

    def calls(frame, _event, _argument):
        return lines if short(frame.f_code.co_filename) else None

    def look():
        while True:
            time.sleep(0.015)
            try:
                with open(os.path.join(folder, "ask")) as file:
                    asked = int(file.read())
                if asked <= state["last"]:
                    continue
                state["last"], ran, state["lines"] = asked, state["lines"], set()
                files = {}
                for name, line in list(ran):
                    files.setdefault(name, []).append(line)
                place = os.path.join(folder, "out", "%d-0-%d" % (os.getpid(), asked))
                with open(place + ".part", "w") as file:
                    json.dump({name: sorted(numbers) for name, numbers in files.items()}, file)
                os.replace(place + ".part", place + ".json")
            except Exception:
                pass

    def begin():
        threading.settrace(None)
        thread = threading.Thread(target=look, daemon=True)
        thread.start()
        threading.settrace(calls)
        sys.settrace(calls)

    if hasattr(os, "register_at_fork"):
        os.register_at_fork(after_in_child=begin)
    begin()

try:
    _bankai()
except Exception:
    pass
`;

/** Calls each route twice, one after the other, and asks the recorder after each call which lines ran. What also ran for an address
 *  that no app has, or only once, does not belong to the route. Usage: trace.js FILE HOST PORT SECONDS TRACE_FOLDER RESULT */
export const TRACE = String.raw`
const fs = require("fs"), http = require("http"), path = require("path");
const [file, host, port, seconds, folder, result] = process.argv.slice(2), requests = JSON.parse(fs.readFileSync(file, "utf8"));
const end = Date.now() + Number(seconds) * 1000, wait = (time) => new Promise((done) => setTimeout(done, time));
const send = ({ method, path, headers, body }) => new Promise((done) => {
  const request = http.request({ host, port: Number(port), method, path, headers: { ...headers, ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) }, timeout: 5000 }, (response) => { response.resume(); response.on("end", () => done(response.statusCode)); response.on("error", () => done(null)); });
  request.on("error", () => done(null)); request.on("timeout", () => request.destroy()); request.end(body);
});
let number = 0, recorders = 0;
const ask = async () => {
  const asked = ++number, mine = "-" + asked + ".json";
  fs.writeFileSync(path.join(folder, "ask.part"), String(asked)); fs.renameSync(path.join(folder, "ask.part"), path.join(folder, "ask"));
  const names = () => fs.readdirSync(path.join(folder, "out")).filter((name) => name.endsWith(mine));
  const until = Date.now() + 1500;
  while (Date.now() < until && names().length < recorders) await wait(10);
  const ran = new Set();
  for (const name of names()) {
    const place = path.join(folder, "out", name);
    try {
      if (fs.statSync(place).size > 5e6) continue;
      for (const [source, lines] of Object.entries(JSON.parse(fs.readFileSync(place, "utf8")))) for (const line of lines) if (Number.isInteger(line) && line > 0) ran.add(source + "\0" + line);
    } catch {}
    try { fs.unlinkSync(place); } catch {}
  }
  return ran;
};
const call = async (request) => { const status = await send(request); return [status, await ask()]; };
(async () => {
  fs.mkdirSync(path.join(folder, "out"), { recursive: true });
  // The first question also shows how many processes answer.
  fs.writeFileSync(path.join(folder, "ask.part"), String(++number)); fs.renameSync(path.join(folder, "ask.part"), path.join(folder, "ask"));
  await wait(2000);
  recorders = fs.readdirSync(path.join(folder, "out")).filter((name) => name.endsWith("-" + number + ".json")).length;
  const routes = {}, everywhere = new Set(); let finished = true;
  if (recorders) {
    for (const request of requests.filter((item) => item.route === null)) for (let round = 0; round < 2; round++) for (const item of (await call(request))[1]) everywhere.add(item);
    for (const request of requests.filter((item) => item.route !== null)) {
      if (Date.now() > end) { finished = false; break; }
      const [status, once] = await call(request);
      if (status === null || status === 404 || status === 405) continue;
      const [, twice] = await call(request);
      const own = routes[request.route] = routes[request.route] || new Set();
      for (const item of once) if (twice.has(item) && !everywhere.has(item)) own.add(item);
    }
  }
  const out = Object.entries(routes).map(([route, ran]) => {
    const files = {};
    for (const item of ran) { const [source, line] = item.split("\0"); (files[source] = files[source] || []).push(Number(line)); }
    return { route: Number(route), code: Object.entries(files).slice(0, 100).map(([source, lines]) => {
      const ranges = [];
      for (const line of lines.sort((a, b) => a - b)) { const last = ranges[ranges.length - 1]; if (last && line === last[1] + 1) last[1] = line; else ranges.push([line, line]); }
      return { file: source.slice(0, 300), lines: ranges.slice(0, 500) };
    }) };
  });
  fs.writeFileSync(result, JSON.stringify({ recorders, finished, routes: out }));
  process.exit(0);
})();
`;
