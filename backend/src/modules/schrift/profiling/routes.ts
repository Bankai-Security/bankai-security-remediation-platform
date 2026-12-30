// Works out the full address of each route. A router's own file says "/ping"; the file that mounts it says "/tools".
import { posix } from "node:path";
import { MAX_ROUTES, type ProfiledApp } from "./types.js";

export type RouteInput = ProfiledApp["routes"][number]["inputs"][number];
export interface FoundRoute { method: string; path: string; file: string; line: number; inputs: RouteInput[]; /** The variable it is added to. */ on: string }
/** A variable that holds an app or a router. `open` means that its prefix could not be read. */
export interface Holder { kind: "app" | "router"; prefix: string; open: boolean }
/** `on.use(prefix, target)`. The target is a variable of this file, or a file. */
export interface Mount { on: string; prefix: string | null; target: string; attribute: string | null; from: string | null; /** Flask's prefix here replaces the blueprint's own. */ replaces: boolean; open: boolean }
export interface Links {
  holders: Map<string, Holder>;
  /** Names this file imports, and what they may be: a file, and the name it has there. Worked out only for routers. */
  imports: Map<string, () => Array<{ file: string; name: string | null }>>;
  mounts: Mount[];
}
interface Address { prefix: string; known: boolean }
interface Edge { file: string; on: string; prefix: string | null; replaces: boolean; open: boolean }

const MAX_DEPTH = 6;
const MAX_ADDRESSES = 3;
/** Stands for whatever a file hands out, when the name is not known. */
const ANY = "*";

const joined = (prefix: string, path: string) => (path === "/" && prefix ? prefix : `/${`${prefix}/${path}`.split("/").filter(Boolean).join("/")}${path.length > 1 && path.endsWith("/") ? "/" : ""}`);

export function fullRoutes(files: Array<{ file: string; routes: FoundRoute[]; links: Links }>): ProfiledApp["routes"] {
  const links = new Map(files.map((item) => [item.file, item.links]));
  const edges = new Map<string, Edge[]>();
  const key = (file: string, on: string) => `${file}\n${on}`;
  for (const { file, links: { mounts, imports, holders } } of files) {
    for (const mount of mounts) {
      let target: string | undefined;
      let name = mount.attribute ?? ANY;
      if (mount.from !== null) target = mount.from;
      else {
        const imported = imports.get(mount.target);
        if (imported) {
          const found = imported().find((candidate) => links.has(candidate.file));
          target = found?.file;
          name = mount.attribute ?? found?.name ?? ANY;
        } else if (holders.has(mount.target)) { target = file; name = mount.target; }
      }
      if (!target || !links.has(target)) continue;
      if (name !== ANY && !links.get(target)!.holders.has(name)) name = ANY;
      const at = key(target, name);
      const list = edges.get(at) ?? [];
      if (list.length < MAX_ADDRESSES) edges.set(at, [...list, { file, on: mount.on, prefix: mount.prefix, replaces: mount.replaces, open: mount.open }]);
    }
  }

  const known = new Map<string, Address[]>();
  const busy = new Set<string>();
  const addresses = (file: string, on: string, depth: number): Address[] => {
    const at = key(file, on);
    const done = known.get(at);
    if (done) return done;
    if (busy.has(at) || depth > MAX_DEPTH) return [{ prefix: "", known: false }];
    const holder = links.get(file)?.holders.get(on);
    const named = edges.get(at);
    const into = named ?? edges.get(key(file, ANY));
    // The file is mounted, but which of its routers that means is only clear when there is one.
    const loose = [...links.get(file)?.holders ?? []].filter(([name, item]) => item.kind === "router" && !edges.has(key(file, name))).length;
    const clear = named !== undefined || (holder ? loose <= 1 : loose === 0);
    const own = holder?.prefix ?? "";
    let found: Address[];
    if (!into) found = [{ prefix: own, known: holder?.kind === "app" && !holder.open }];
    else {
      busy.add(at);
      found = into.flatMap((edge) => addresses(edge.file, edge.on, depth + 1).map((parent) => ({
        prefix: joined(joined(parent.prefix, edge.prefix ?? "/"), edge.replaces && edge.prefix !== null ? "/" : own || "/"),
        known: clear && parent.known && !edge.open && !(holder?.open && !(edge.replaces && edge.prefix !== null)),
      }))).slice(0, MAX_ADDRESSES);
      busy.delete(at);
    }
    known.set(at, found);
    return found;
  };

  const out: ProfiledApp["routes"] = [];
  for (const { file, routes } of files) {
    for (const { on, path, ...route } of routes) {
      for (const address of addresses(file, on, 0)) {
        if (out.length >= MAX_ROUTES) return out;
        out.push({ ...route, path: joined(address.prefix === "/" ? "" : address.prefix, path || "/").slice(0, 300), mounted: address.known });
      }
    }
  }
  return out;
}

const JS_ENDINGS = ["", ".js", ".ts", ".mjs", ".cjs", ".jsx", ".tsx", "/index.js", "/index.ts"];
export function jsFiles(from: string, specifier: string): string[] {
  const base = posix.join(posix.dirname(from), specifier);
  // TypeScript imports "./x.js" and means "./x.ts".
  return [...JS_ENDINGS.map((ending) => base + ending), ...(/\.[cm]?js$/.test(base) ? [base.replace(/js$/, "ts")] : [])];
}

/** The files `from <module> import <name>` can mean: the module itself, or a module of that name inside it. */
export function pythonFiles(from: string, module: string, name: string): Array<{ file: string; name: string | null }> {
  const dots = /^\.*/.exec(module)![0].length;
  let base = dots ? posix.dirname(from) : ".";
  for (let index = 1; index < dots; index++) base = posix.dirname(base);
  const rest = module.slice(dots).replaceAll(".", "/");
  const bases = (dots ? [base] : [".", "src"]).map((folder) => posix.join(folder, rest));
  return [
    ...bases.map((folder) => ({ file: posix.join(folder, `${name}.py`), name: null })),
    ...bases.flatMap((folder) => [`${folder}.py`, posix.join(folder, "__init__.py")]).map((file) => ({ file, name })),
  ];
}
