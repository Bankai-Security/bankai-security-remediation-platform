import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("..", import.meta.url));
const files = readdirSync(src, { recursive: true }).map((name) => String(name).replaceAll("\\", "/")).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
const imports = (file: string) => [...readFileSync(resolve(src, file), "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)]
  .map((match) => relative(src, resolve(src, dirname(file), match[1]!)).replaceAll("\\", "/").replace(/\.js$/, ".ts"));
const edges = files.flatMap((from) => imports(from).map((to) => ({ from, to })));
const broken = (rule: (edge: { from: string; to: string }) => boolean) => edges.filter(rule).map(({ from, to }) => `${from} imports ${to}`);
const inside = (path: string, folder: string) => path.startsWith(`${folder}/`);

describe("module boundaries", () => {
  it("sees the code it checks", () => {
    expect(edges).toContainEqual({ from: "jobs/fix-pr.job.ts", to: "modules/schrift/index.ts" });
  });

  it("modules never reach up into the API or the jobs", () => {
    expect(broken(({ from, to }) => inside(from, "modules") && /^(controllers|routes|middleware|jobs)\/|^(app|server|worker)\.ts$/.test(to))).toEqual([]);
  });

  it("each module uses only the ones it may, so there are no loops", () => {
    // docs/architecture/MODULE_DEPENDENCIES.md explains the order.
    const allowed: Record<string, string[]> = {
      findings: [],
      integrations: ["findings"],
      schrift: ["findings", "integrations"],
      quincy: ["integrations"],
      remediation: ["findings", "integrations"],
      tickets: ["findings", "integrations", "remediation"],
      orchestration: ["findings", "integrations", "schrift", "tickets"],
    };
    const moduleOf = (path: string) => /^modules\/([^/]+)\//.exec(path)?.[1];
    expect([...new Set(files.map(moduleOf).filter(Boolean))].sort()).toEqual(Object.keys(allowed).sort());
    expect(broken(({ from, to }) => {
      const [user, used] = [moduleOf(from), moduleOf(to)];
      return Boolean(user && used && user !== used && !allowed[user]!.includes(used));
    })).toEqual([]);
  });

  it("shared code and contracts know nothing about the modules", () => {
    expect(broken(({ from, to }) => /^(lib|contracts)\//.test(from) && !/^(lib|contracts)\/|^env\.ts$/.test(to))).toEqual([]);
  });

  it("the integrations do not know each other, except that a Jenkinsfile is fetched from GitHub", () => {
    const service = (path: string) => /^modules\/integrations\/([^/]+)\//.exec(path)?.[1];
    expect(broken(({ from, to }) => Boolean(service(from) && service(to) && service(from) !== service(to))
      && !(from === "modules/integrations/jenkins/jenkins-checkout.ts" && to === "modules/integrations/github/github.ts"))).toEqual([]);
  });

  it("the rest of Bankai uses Schrift through its index and its reports", () => {
    expect(broken(({ from, to }) => inside(to, "modules/schrift") && !inside(from, "modules/schrift")
      && to !== "modules/schrift/index.ts" && !inside(to, "modules/schrift/reporting"))).toEqual([]);
  });

  it("the rest of Bankai uses Quincy through its index", () => {
    expect(edges).toContainEqual({ from: "worker.ts", to: "modules/quincy/index.ts" });
    expect(broken(({ from, to }) => inside(to, "modules/quincy") && !inside(from, "modules/quincy") && to !== "modules/quincy/index.ts")).toEqual([]);
  });

  it("Quincy's decisions depend on nothing outside themselves", () => {
    for (const folder of ["modules/quincy/baseline", "modules/quincy/verification"]) {
      expect(broken(({ from, to }) => inside(from, folder) && !inside(to, folder))).toEqual([]);
    }
  });

  it("scanning needs no database, settings or GitHub client", () => {
    const allowed = ["modules/findings/csv-ingest.ts", "modules/findings/finding-types.ts", "modules/integrations/github/github.ts", "lib/logger.ts"];
    expect(broken(({ from, to }) => inside(from, "modules/schrift") && !inside(from, "modules/schrift/reporting") && !inside(to, "modules/schrift") && !allowed.includes(to))).toEqual([]);
    // From findings and integrations it takes types only.
    for (const file of files.filter((name) => inside(name, "modules/schrift") && !inside(name, "modules/schrift/reporting"))) {
      expect(readFileSync(resolve(src, file), "utf8"), file).not.toMatch(/^import (?!type )[^;]*(integrations|findings)\/[^;]*\.js/m);
    }
  });

  it("Schrift and Quincy do not know each other", () => {
    expect(broken(({ from, to }) => (inside(from, "modules/schrift") && inside(to, "modules/quincy")) || (inside(from, "modules/quincy") && inside(to, "modules/schrift")))).toEqual([]);
  });
});
