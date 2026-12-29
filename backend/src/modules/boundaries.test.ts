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
    const allowed = ["lib/csv-ingest.ts", "lib/finding-types.ts", "lib/github.ts", "lib/logger.ts"];
    expect(broken(({ from, to }) => inside(from, "modules/schrift") && !inside(from, "modules/schrift/reporting") && !inside(to, "modules/schrift") && !allowed.includes(to))).toEqual([]);
    // From these two it takes types only.
    for (const file of files.filter((name) => inside(name, "modules/schrift") && !inside(name, "modules/schrift/reporting"))) {
      expect(readFileSync(resolve(src, file), "utf8"), file).not.toMatch(/^import (?!type )[^;]*lib\/(github|csv-ingest)\.js/m);
    }
  });

  it("Schrift and Quincy do not know each other", () => {
    expect(broken(({ from, to }) => (inside(from, "modules/schrift") && inside(to, "modules/quincy")) || (inside(from, "modules/quincy") && inside(to, "modules/schrift")))).toEqual([]);
  });
});
