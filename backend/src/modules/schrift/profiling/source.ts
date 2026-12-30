// Reads what source files say about routes, settings and the port. Line by line, with simple patterns, so that a
// hostile file cannot make it slow. It understands no code: a route built at run time is not found.
import { posix } from "node:path";
import { MAX_ROUTES, MAX_SETTINGS, type Inferred, type ProfiledApp } from "./types.js";

const MAX_LINE = 1_000;
type Route = ProfiledApp["routes"][number];
type Setting = ProfiledApp["settings"][number];

export interface SourceFacts {
  routes: Route[];
  settings: Setting[];
  port: Inferred<number> | null;
  /** Python only: `name = FastAPI(...)` and `name = Flask(...)`, by framework. */
  pythonApps: Array<{ framework: "FastAPI" | "Flask"; file: string; variable: string }>;
}

const JS_ROUTE = /\b\w*(?:app|router|server|fastify|routes?|api)\.(get|post|put|patch|delete|all)\(\s*(["'`])(\/[^"'`]{0,250})\2/gi;
const NEST_CONTROLLER = /@Controller\(\s*(?:(["'`])([^"'`]{0,150})\1)?/;
const NEST_ROUTE = /@(Get|Post|Put|Patch|Delete|All)\(\s*(?:(["'`])([^"'`]{0,150})\2)?\s*\)/;
const PY_ROUTE = /^\s*@\w+(?:\.\w+)?\.(get|post|put|patch|delete|route)\(\s*(["'])(\/[^"']{0,250})\2/;
const PY_METHODS = /methods\s*=\s*[[(]([^\])]{1,100})[\])]/;
const DJANGO_ROUTE = /^\s*(?:re_)?path\(\s*r?(["'])([^"']{0,250})\1/;
const JS_SETTING = /process\.env(?:\.([A-Z][A-Z0-9_]{0,99})\b|\[\s*["']([A-Z][A-Z0-9_]{0,99})["']\s*\])\s{0,5}(\|\||\?\?)?/g;
const PY_SETTING = /(?:os\.)?(?:environ\[\s*["']([A-Z][A-Z0-9_]{0,99})["']\s*\]|(?:environ\.get|getenv)\(\s*["']([A-Z][A-Z0-9_]{0,99})["']\s{0,5}(,)?)/g;
const JS_PORT = /\.listen\(\s*(\d{2,5})\b|\bPORT\b["'\])]{0,3}\s{0,5}(?:\|\||\?\?)\s{0,5}["']?(\d{2,5})\b/;
const PY_PORT = /\bport\s{0,3}=\s{0,3}(\d{2,5})\b|["']PORT["']\s{0,3},\s{0,3}["']?(\d{2,5})\b/;
const PY_APP = /^(\w{1,60})\s{0,5}(?::\s{0,5}\w{1,40}\s{0,5})?=\s{0,5}(?:\w{1,40}\.)?(FastAPI|Flask)\(/;
export const SECRET = /KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|DSN|AUTH|(_|^)(URL|URI)$/;
/** Set by the platform, not by the customer. */
export const PLATFORM = new Set(["NODE_ENV", "PORT", "HOST", "HOME", "PATH", "CI", "TZ", "PYTHONPATH"]);

export async function readSource(paths: string[], read: (path: string) => Promise<string | null>, root: string, atOnce: number): Promise<SourceFacts> {
  const parts = new Map<string, SourceFacts>();
  const queue = [...paths];
  await Promise.all(Array.from({ length: atOnce }, async () => {
    for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
      const text = await read(path);
      if (text !== null) parts.set(path, readFile(path, text, root));
    }
  }));
  // In the order of the paths, so that the same commit always gives the same profile.
  const facts = paths.flatMap((path) => parts.get(path) ?? []);
  const settings = new Map<string, Setting>();
  for (const setting of facts.flatMap((part) => part.settings)) {
    const known = settings.get(setting.name);
    // Read without a fallback anywhere means it is needed.
    if (!known) settings.set(setting.name, setting);
    else if (known.optional && !setting.optional) settings.set(setting.name, setting);
  }
  return {
    routes: facts.flatMap((part) => part.routes).slice(0, MAX_ROUTES),
    settings: [...settings.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_SETTINGS),
    port: facts.find((part) => part.port)?.port ?? null,
    pythonApps: facts.flatMap((part) => part.pythonApps),
  };
}

function readFile(path: string, text: string, root: string): SourceFacts {
  const python = path.endsWith(".py");
  const file = posix.relative(root, path).slice(0, 300);
  const out: SourceFacts = { routes: [], settings: [], port: null, pythonApps: [] };
  const route = (method: string, at: string, line: number) => out.routes.push({ method: method.toUpperCase(), path: at.slice(0, 300), file, line });
  const setting = (name: string, optional: boolean) => {
    if (!PLATFORM.has(name)) out.settings.push({ name, from: file, optional, secret: SECRET.test(name) });
  };
  const port = (value: string | undefined) => {
    const number = Number(value);
    if (!out.port && number >= 1 && number <= 65_535) out.port = { value: number, from: file };
  };
  let controller = "";
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.length > MAX_LINE || /^\s*(\/\/|\*|\/\*|#)/.test(line)) return;
    const at = index + 1;
    if (python) {
      const app = PY_APP.exec(line);
      if (app) out.pythonApps.push({ framework: app[2] as "FastAPI" | "Flask", file, variable: app[1]! });
      const found = PY_ROUTE.exec(line);
      if (found && found[1] !== "route") route(found[1]!, found[3]!, at);
      else if (found) {
        const methods = [...(PY_METHODS.exec(line)?.[1] ?? "GET").matchAll(/[A-Za-z]{3,7}/g)].map((item) => item[0]);
        for (const method of methods) route(method, found[3]!, at);
      }
      const django = posix.basename(path) === "urls.py" ? DJANGO_ROUTE.exec(line) : null;
      if (django) route("ALL", `/${django[2]!.replace(/^\^?\/?/, "")}`, at);
      for (const match of line.matchAll(PY_SETTING)) setting((match[1] ?? match[2])!, Boolean(match[3]));
      const number = PY_PORT.exec(line);
      if (number) port(number[1] ?? number[2]);
      return;
    }
    for (const match of line.matchAll(JS_ROUTE)) route(match[1]!, match[3]!, at);
    const prefix = NEST_CONTROLLER.exec(line);
    if (prefix) controller = prefix[2] ?? "";
    const nest = NEST_ROUTE.exec(line);
    if (nest) route(nest[1]!, posix.join("/", controller, nest[3] ?? ""), at);
    for (const match of line.matchAll(JS_SETTING)) setting((match[1] ?? match[2])!, Boolean(match[3]));
    const number = JS_PORT.exec(line);
    if (number) port(number[1] ?? number[2]);
  });
  return out;
}
