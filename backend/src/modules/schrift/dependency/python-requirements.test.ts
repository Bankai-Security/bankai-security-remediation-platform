import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { absenceIsEvidence, parseRequirement, readRequirements, removeEscapingLinks, resolveRequirements } from "./python-requirements.js";

let base = ""; let root = ""; let workspace = "";
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "bankai-req-")); root = join(base, "repo"); workspace = join(base, "work");
  await mkdir(root); await mkdir(workspace);
});
afterEach(() => rm(base, { recursive: true, force: true }));
const lines = async (text: string, file = "requirements.txt") => {
  await writeFile(join(root, file), text);
  const read = await readRequirements(root, file);
  return { names: read.requirements.map((item) => `${item.name}${item.extras}${item.specifier}${item.marker ? `;${item.marker}` : ""}`), constraints: read.constraints.map((item) => item.name), skipped: read.skipped };
};

describe("readRequirements", () => {
  it("keeps plain packages, extras, version ranges and markers", async () => {
    expect(await lines("\uFEFF# app\nrequests==2.19.0  # http\nuvicorn[standard]>=0.2,<1\nzope.interface\nPyYAML == 5.1 ; python_version >= '3.8'\nfoo==1.0 \\\n    --hash=sha256:abc \\\n    --hash=sha256:def\n"))
      .toEqual({ names: ["requests==2.19.0", "uvicorn[standard]>=0.2,<1", "zope.interface", "PyYAML== 5.1;python_version >= '3.8'", "foo==1.0"], constraints: [], skipped: 0 });
  });

  it("never passes on options, paths or URLs", async () => {
    expect(await lines(["--no-binary :all:", "--find-links .", "--index-url https://evil.example/simple", "./pkg", "-e ./pkg", "../pkg", "pkg @ file:///tmp/pkg", "git+https://evil.example/x.git",
      "https://evil.example/x.tar.gz", "pkg-1.0.tar.gz/", "ok==1.0 --global-option=x --config-settings=y", "bad==${HOME}", "x==1 ; '$(id)' == ''"].join("\n")))
      .toEqual({ names: ["ok==1.0"], constraints: [], skipped: 9 });
  });

  it("follows includes and constraints only inside the repository", async () => {
    await mkdir(join(root, "more"));
    await writeFile(join(root, "more", "base.txt"), "jinja2==2.10\n-r ../requirements.txt\n");
    await writeFile(join(root, "limits.txt"), "urllib3<2\n");
    await writeFile(join(base, "outside.txt"), "secret==1\n");
    expect(await lines("-r more/base.txt\n-c limits.txt\n-r ../outside.txt\n-r /proc/1/environ\n-r missing.txt\nflask\n"))
      .toEqual({ names: ["jinja2==2.10", "flask"], constraints: ["urllib3"], skipped: 3 });
  });

  it("handles long lines quickly", async () => {
    const start = Date.now();
    await lines(`${"a-".repeat(200_000)}!\nx${"==1,".repeat(100_000)}!\nx${" --hash=".repeat(90_000)}\n`);
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(parseRequirement("a==1.0-1")).toMatchObject({ name: "a", specifier: "==1.0-1" });
  });
});

describe.skipIf(process.platform === "win32")("removeEscapingLinks", () => {
  it("removes links out of the repository and keeps the others", async () => {
    await writeFile(join(root, "real.txt"), "x");
    await symlink("real.txt", join(root, "inside.txt"));
    await symlink("/etc/hostname", join(root, "requirements.txt"));
    await symlink("/etc", join(root, "folder"));
    await symlink("nowhere", join(root, "broken"));
    await removeEscapingLinks(root);
    expect((await readdir(root)).sort()).toEqual(["inside.txt", "real.txt"]);
  });
});

describe("resolveRequirements", () => {
  const parse = (...items: string[]) => ({ requirements: items.map((item) => parseRequirement(item)!), constraints: [], skipped: 0 });
  const report = (...items: Array<[string, string]>) => ({ stdout: JSON.stringify({ install: items.map(([name, version]) => ({ metadata: { name, version } })) }) });

  it("resolves everything with prebuilt packages only, away from the repository", async () => {
    const run = vi.fn().mockResolvedValue(report(["requests", "2.19.0"], ["urllib3", "1.23"]));
    expect(await resolveRequirements(parse("requests==2.19.0"), workspace, run)).toEqual({ lines: ["requests==2.19.0", "urllib3==1.23"], checked: ["requests", "urllib3"], partial: null });
    const [command, args, cwd] = run.mock.calls[0]!;
    expect([command, cwd]).toEqual(["pip", workspace]);
    expect(args.join(" ")).toContain("--isolated --dry-run --ignore-installed --only-binary :all:");
  });

  it("checks a package without a prebuilt version at its pinned version and says what it left out", async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("pip exited 1: ERROR: No matching distribution found for PyYAML==5.1"))
      .mockRejectedValueOnce(new Error("ERROR: No matching distribution found for docopt>=0.6.2 (from num2words)"))
      .mockResolvedValueOnce(report(["Flask", "3.0"], ["pyyaml", "6.0"]));
    const result = await resolveRequirements(parse("PyYAML==5.1", "num2words", "flask"), workspace, run);
    expect(result.lines).toEqual(["Flask==3.0", "PyYAML==5.1"]);
    expect(result.checked).toEqual(["flask", "pyyaml"]);
    expect(result.partial).toContain("pyyaml, num2words");
    expect(result.partial).toContain("1 unpinned");
    expect(await readFile(join(workspace, "requirements.txt"), "utf8")).toBe("flask\n");
  });

  it("fails on any other pip error, such as conflicting versions", async () => {
    await expect(resolveRequirements(parse("a==1"), workspace, vi.fn().mockRejectedValue(new Error("ResolutionImpossible")))).rejects.toThrow("ResolutionImpossible");
  });
});

describe("absenceIsEvidence", () => {
  const partial = { "requirements.txt": ["pyyaml"] };
  const finding = (component: string, filePath = "requirements.txt", findingType = "pip-audit") => ({ component, filePath, findingType });
  it("only trusts a missing finding for packages that were checked", () => {
    expect(absenceIsEvidence(undefined, finding("docopt"))).toBe(true);
    expect(absenceIsEvidence(partial, finding("PyYAML"))).toBe(true);
    expect(absenceIsEvidence(partial, finding("docopt"))).toBe(false);
    expect(absenceIsEvidence(partial, finding("docopt", "docopt"))).toBe(false);
    expect(absenceIsEvidence(partial, finding("docopt", "other/requirements.txt"))).toBe(true);
    expect(absenceIsEvidence(partial, finding("docopt", "requirements.txt", "osv"))).toBe(true);
  });
});
