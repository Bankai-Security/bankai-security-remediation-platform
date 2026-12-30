// Reads what source files say about routes, settings and the port. Line by line, with simple patterns, so that a
// hostile file cannot make it slow. It understands no code: a route built at run time is not found.
import { posix } from "node:path";
import { fullRoutes, jsFiles, pythonFiles, type FoundRoute, type Links, type RouteInput } from "./routes.js";
import { MAX_INPUTS, MAX_SETTINGS, type Inferred, type ProfiledApp } from "./types.js";

const MAX_LINE = 1_000;
/** A route reads its inputs within this many lines. */
const ROUTE_LINES = 60;
type Route = ProfiledApp["routes"][number];
type Setting = ProfiledApp["settings"][number];

export interface SourceFacts {
  routes: Route[];
  settings: Setting[];
  port: Inferred<number> | null;
  /** Python only: `name = FastAPI(...)` and `name = Flask(...)`, by framework. */
  pythonApps: Array<{ framework: "FastAPI" | "Flask"; file: string; variable: string }>;
}
interface FileFacts extends Omit<SourceFacts, "routes"> { file: string; routes: FoundRoute[]; links: Links; nestPrefix: string | null }

const JS_ROUTE = /\b(\w{1,60})\.(get|post|put|patch|delete|all)\(\s*(["'`])(\/[^"'`]{0,250})\3/gi;
/** What a router is usually called. Any other name counts only when this file makes it a router. */
const ROUTER_NAME = /(?:app|router|server|fastify|routes?|api)$/i;
/** A call whose first argument is on the next line. */
const CALL_OPEN = /\.(?:get|post|put|patch|delete|all|use|register|route|include_router|register_blueprint)\(\s{0,5}$/;
const JS_HOLDER = /^\s{0,60}(?:export\s{1,5})?(?:(?:const|let|var)\s{1,5})?(\w{1,60})\s{0,5}(?::[^=]{1,60})?=\s{0,5}(?:new\s{1,5})?(?:(express|fastify|Fastify)|(?:\w{1,60}\.)?Router)\(/;
const JS_IMPORT = /\b(?:const|let|var|import)\s{1,5}(\w{1,60}|\{[^{}]{1,300}\})\s{0,5}(?:=\s{0,5}require\(\s{0,5}|from\s{1,5})["'](\.[^"']{1,200})["']/;
const JS_MOUNT = /\b(\w{1,60})\.(use|register)\(\s{0,5}(?:(["'`])(\/[^"'`]{0,250})\3\s{0,5},)?(.*)$/;
const JS_REQUIRED = /\brequire\(\s{0,5}["'](\.[^"']{1,200})["']/;
const JS_LAST = /\b(\w{1,60})(?:\.(\w{1,60}))?\s{0,5}\)\s{0,5};?\s{0,5}$/;
const JS_INPUT = /\breq(?:uest)?\.(query|body)(?:\.(\w{1,60})|\[\s{0,5}["']([\w-]{1,60})["'])/g;
const JS_INPUTS = /\{([^{}]{1,300})\}\s{0,5}=\s{0,5}req(?:uest)?\.(query|body)\b/;
const NEST_INPUT = /@(Query|Body)\(\s{0,5}["']([\w-]{1,60})["']/g;
const NEST_PREFIX = /\.setGlobalPrefix\(\s{0,5}["']([\w/-]{1,100})["']/;
const NEST_CONTROLLER = /@Controller\(\s*(?:(["'`])([^"'`]{0,150})\1)?/;
const NEST_ROUTE = /@(Get|Post|Put|Patch|Delete|All)\(\s*(?:(["'`])([^"'`]{0,150})\2)?\s*\)/;
const PY_ROUTE = /^\s*@(\w+(?:\.\w+)?)\.(get|post|put|patch|delete|route)\(\s*(["'])(\/[^"']{0,250}|)\3/;
const PY_ROUTER = /^(\w{1,60})\s{0,5}(?::\s{0,5}\w{1,40}\s{0,5})?=\s{0,5}(?:\w{1,40}\.)?(?:APIRouter|Blueprint)\(/;
const PY_PREFIX = /\b(?:url_)?prefix\s{0,5}=\s{0,5}["']([^"']{0,250})["']/;
const PY_IMPORT = /^\s{0,20}from\s{1,5}([.\w]{1,200})\s{1,5}import\s{1,5}\(?(.{1,300})/;
const PY_MOUNT = /\b(\w{1,60})\.(include_router|register_blueprint)\(\s{0,5}(\w{1,60})(?:\.(\w{1,60}))?/;
const PY_INPUT = /\brequest\.(args|values|query_params|form|json)(?:\.get(?:list)?\(|\[)\s{0,5}["']([\w-]{1,60})["']/g;
const PY_ARGUMENT = /\b(\w{1,60})\s{0,5}:\s{0,5}(?:Optional\[)?(?:str|int|float|bool)\b/g;
const DJANGO_INCLUDE = /\binclude\(\s{0,5}["']([\w.]{1,200})["']/;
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
  const parts = new Map<string, FileFacts>();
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
  const nestPrefix = facts.find((part) => part.nestPrefix !== null)?.nestPrefix;
  if (nestPrefix) for (const part of facts) for (const route of part.routes) if (route.on === NEST) route.path = posix.join("/", nestPrefix, route.path);
  return {
    routes: fullRoutes(facts),
    settings: [...settings.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_SETTINGS),
    port: facts.find((part) => part.port)?.port ?? null,
    pythonApps: facts.flatMap((part) => part.pythonApps),
  };
}

/** Names for what has no variable. */
const NEST = "@nest";
const DJANGO = "@django";

function readFile(path: string, text: string, root: string): FileFacts {
  const python = path.endsWith(".py");
  const file = posix.relative(root, path).slice(0, 300);
  const urls = posix.basename(path) === "urls.py";
  const links: Links = { holders: new Map([[NEST, { kind: "app", prefix: "", open: false }]]), imports: new Map(), mounts: [] };
  if (urls) links.holders.set(DJANGO, { kind: "app", prefix: "", open: false });
  const out: FileFacts = { file, routes: [], settings: [], port: null, pythonApps: [], links, nestPrefix: null };
  let current: { routes: FoundRoute[]; until: number; signature: boolean } | null = null;
  const route = (on: string, methods: string[], at: string, line: number) => {
    const routes = methods.map((method) => ({ on, method: method.toUpperCase(), path: at.slice(0, 300), file, line, inputs: [] as RouteInput[] }));
    out.routes.push(...routes);
    current = { routes, until: line + ROUTE_LINES, signature: false };
  };
  const input = (name: string, where: RouteInput["in"]) => {
    for (const { inputs } of current?.routes ?? []) if (inputs.length < MAX_INPUTS && !inputs.some((item) => item.name === name && item.in === where)) inputs.push({ name, in: where });
  };
  const setting = (name: string, optional: boolean) => {
    if (!PLATFORM.has(name)) out.settings.push({ name, from: file, optional, secret: SECRET.test(name) });
  };
  const port = (value: string | undefined) => {
    const number = Number(value);
    if (!out.port && number >= 1 && number <= 65_535) out.port = { value: number, from: file };
  };
  let controller = "";
  let held: { line: string; at: number } | null = null;
  text.split(/\r?\n/).forEach((written, index) => {
    if (written.length > MAX_LINE || /^\s*(\/\/|\*|\/\*|#)/.test(written)) return;
    const line = held ? held.line.trimEnd() + written.trim() : written;
    const at = held?.at ?? index + 1;
    if (!held && CALL_OPEN.test(line)) { held = { line, at }; return; }
    held = null;
    if (line.length > MAX_LINE) return;
    if (current && at > current.until) current = null;
    if (python) {
      const app = PY_APP.exec(line);
      if (app) {
        out.pythonApps.push({ framework: app[2] as "FastAPI" | "Flask", file, variable: app[1]! });
        links.holders.set(app[1]!, { kind: "app", prefix: "", open: false });
      }
      pythonLinks(line, file, links);
      const found = PY_ROUTE.exec(line);
      if (found && found[2] !== "route") route(found[1]!, [found[2]!], found[4]!, at);
      else if (found) route(found[1]!, [...(PY_METHODS.exec(line)?.[1] ?? "GET").matchAll(/[A-Za-z]{3,7}/g)].map((item) => item[0]), found[4]!, at);
      const django = urls ? DJANGO_ROUTE.exec(line) : null;
      if (django) {
        const address = `/${django[2]!.replace(/^\^?\/?/, "")}`;
        const included = DJANGO_INCLUDE.exec(line)?.[1];
        if (included) links.mounts.push({ on: DJANGO, prefix: address, target: "", attribute: DJANGO, from: `${included.replaceAll(".", "/")}.py`, replaces: false, open: false });
        else { route(DJANGO, ["ALL"], address, at); current = null; }
      }
      if (current) {
        const now: { routes: FoundRoute[]; signature: boolean } = current;
        // FastAPI takes a simple argument that is not in the path from the query.
        if (/^\s*(async\s+)?def\s/.test(line)) now.signature = !/route/i.test(found?.[2] ?? "");
        if (now.signature) {
          for (const match of line.matchAll(PY_ARGUMENT)) if (!now.routes[0]?.path.includes(`{${match[1]}`)) input(match[1]!, "query");
          if (/\)\s*(->.*)?:\s*(#.*)?$/.test(line)) now.signature = false;
        }
        for (const match of line.matchAll(PY_INPUT)) input(match[2]!, /form|json/.test(match[1]!) ? "body" : "query");
      }
      for (const match of line.matchAll(PY_SETTING)) setting((match[1] ?? match[2])!, Boolean(match[3]));
      const number = PY_PORT.exec(line);
      if (number) port(number[1] ?? number[2]);
      return;
    }
    jsLinks(line, file, links);
    for (const match of line.matchAll(JS_ROUTE)) if (ROUTER_NAME.test(match[1]!) || links.holders.has(match[1]!)) route(match[1]!, [match[2]!], match[4]!, at);
    const prefix = NEST_CONTROLLER.exec(line);
    if (prefix) controller = prefix[2] ?? "";
    const nest = NEST_ROUTE.exec(line);
    if (nest) route(NEST, [nest[1]!], posix.join("/", controller, nest[3] ?? ""), at);
    out.nestPrefix ??= NEST_PREFIX.exec(line)?.[1] ?? null;
    if (current) {
      for (const match of line.matchAll(JS_INPUT)) input((match[2] ?? match[3])!, match[1] as RouteInput["in"]);
      for (const match of line.matchAll(NEST_INPUT)) input(match[2]!, match[1]!.toLowerCase() as RouteInput["in"]);
      const several = JS_INPUTS.exec(line);
      for (const item of several?.[1]!.split(",") ?? []) {
        const name = /^\s*(\w{1,60})/.exec(item)?.[1];
        if (name) input(name, several![2] as RouteInput["in"]);
      }
    }
    for (const match of line.matchAll(JS_SETTING)) setting((match[1] ?? match[2])!, Boolean(match[3]));
    const number = JS_PORT.exec(line);
    if (number) port(number[1] ?? number[2]);
  });
  return out;
}

function jsLinks(line: string, file: string, links: Links): void {
  const holder = JS_HOLDER.exec(line);
  if (holder) links.holders.set(holder[1]!, { kind: holder[2] ? "app" : "router", prefix: "", open: false });
  const imported = JS_IMPORT.exec(line);
  if (imported) {
    const files = (name: string | null) => () => jsFiles(file, imported[2]!).map((item) => ({ file: item, name }));
    const names = imported[1]!.startsWith("{") ? imported[1]!.slice(1, -1).split(",") : null;
    if (!names) links.imports.set(imported[1]!, files(null));
    for (const item of names ?? []) {
      const [, name, as] = /^\s*(\w{1,60})(?:\s*(?::|as\s)\s*(\w{1,60}))?/.exec(item) ?? [];
      if (name) links.imports.set(as ?? name, files(name));
    }
  }
  const mount = JS_MOUNT.exec(line);
  if (!mount) return;
  const register = mount[2] === "register";
  const rest = mount[5]!;
  const required = JS_REQUIRED.exec(rest)?.[1];
  const last = register ? /^\s{0,5}(\w{1,60})(?:\.(\w{1,60}))?/.exec(rest) : JS_LAST.exec(rest);
  if (!required && !last) return;
  const prefix = register ? /\bprefix:\s{0,5}["'`]([^"'`]{0,250})["'`]/.exec(rest)?.[1] ?? null : mount[4] ?? null;
  // Without a prefix it can still be there, on a line below or in a variable.
  const open = prefix === null && (register ? !/\)\s*;?\s*$/.test(rest) || /prefix/.test(rest) : rest.includes(","));
  for (const from of required ? jsFiles(file, required) : [null]) links.mounts.push({ on: mount[1]!, prefix, target: last?.[1] ?? "", attribute: required ? null : last?.[2] ?? null, from, replaces: false, open });
}

function pythonLinks(line: string, file: string, links: Links): void {
  const router = PY_ROUTER.exec(line);
  const prefix = PY_PREFIX.exec(line)?.[1] ?? null;
  const closed = /\)\s*(#.*)?$/.test(line);
  if (router) links.holders.set(router[1]!, { kind: "router", prefix: prefix ?? "", open: prefix === null && (!closed || line.includes("prefix")) });
  const imported = PY_IMPORT.exec(line);
  for (const item of imported?.[2]!.split(",") ?? []) {
    const [, name, as] = /^\s*(\w{1,60})(?:\s+as\s+(\w{1,60}))?/.exec(item) ?? [];
    if (name) links.imports.set(as ?? name, () => pythonFiles(file, imported![1]!, name));
  }
  const mount = PY_MOUNT.exec(line);
  if (mount) links.mounts.push({ on: mount[1]!, prefix, target: mount[3]!, attribute: mount[4] ?? null, from: null, replaces: mount[2] === "register_blueprint", open: prefix === null && (!closed || line.includes("prefix")) });
}
