import { describe, expect, it, vi } from "vitest";
import { pickVersion, repairNpmLockfiles, type NpmManifestFetcher, type NpmVersionManifest } from "./npm-lockfile.js";

// Real registry values for ejs 3.1.7 and the hash Kido fabricated for it in bankai-vuln-playground#1:
// the first 45 base64 characters match, the rest was invented, so `npm ci` failed with EINTEGRITY.
const EJS_317_INTEGRITY = "sha512-BIar7R6abbUxDA3bfXrO4DSgwo8I+fB5/1zgujl3HLLjwd6+9iOnrT+t3grn2qbk9vOgBubXOFwX2m9axoFaGw==";
const FABRICATED_INTEGRITY = "sha512-BIar7R6abbUxDA3bfXrO4DSgwo8I+fB5/1zgujl3HLLjwd6+9iOnrT+t3eh+qqEbvs53PgXsWXURTMfXPIG5vA==";

const registry: Record<string, NpmVersionManifest> = {
  "ejs@3.1.7": {
    name: "ejs", version: "3.1.7", license: "Apache-2.0",
    dist: { tarball: "https://registry.npmjs.org/ejs/-/ejs-3.1.7.tgz", integrity: EJS_317_INTEGRITY },
    dependencies: { jake: "^10.8.5" }, bin: { ejs: "./bin/cli.js" }, engines: { node: ">=0.10.0" },
  },
  "ejs@3.1.6": {
    name: "ejs", version: "3.1.6", license: "Apache-2.0",
    dist: { tarball: "https://registry.npmjs.org/ejs/-/ejs-3.1.6.tgz", integrity: "sha512-9lt9Zse4hPucPkoP7FHDF0LQAlGyF9JVpnClFLFH3aSSbxmyoqINRpp/9wePWJTUl4KOQwRL72Iw3InHPDkoGw==" },
    dependencies: { jake: "^10.6.1" }, bin: { ejs: "bin/cli.js" }, engines: { node: ">=0.10.0" },
  },
  "ms@2.1.3": {
    name: "ms", version: "2.1.3", license: "MIT",
    dist: { tarball: "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz", integrity: "sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==" },
  },
};

const fakeRegistry: NpmManifestFetcher = async (name, version) => registry[`${name}@${version}`] ?? null;

function lockfile(ejs: { version: string; integrity: string; jakeRange: string; jakeVersion?: string }, rootEjs = ejs.version) {
  return `${JSON.stringify({
    name: "bankai-vuln-playground",
    version: "0.1.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "bankai-vuln-playground", version: "0.1.0", license: "UNLICENSED", dependencies: { ejs: rootEjs } },
      "node_modules/ejs": {
        version: ejs.version,
        resolved: `https://registry.npmjs.org/ejs/-/ejs-${ejs.version}.tgz`,
        integrity: ejs.integrity,
        license: "Apache-2.0",
        dependencies: { jake: ejs.jakeRange },
        bin: { ejs: "bin/cli.js" },
        engines: { node: ">=0.10.0" },
      },
      "node_modules/jake": {
        version: ejs.jakeVersion ?? "10.9.4",
        resolved: `https://registry.npmjs.org/jake/-/jake-${ejs.jakeVersion ?? "10.9.4"}.tgz`,
        integrity: "sha512-wpHYzhxiVQL+IV05BLE2Xn34zW1S223hvjtqk0+gsPrwd/8JNLXJgZZM/iPFsYc1xyphF+6M6EvdE5E9MBGkDA==",
        license: "Apache-2.0",
      },
    },
  }, null, 2)}\n`;
}

const packageJson = (ejs: string) => `${JSON.stringify({ name: "bankai-vuln-playground", version: "0.1.0", dependencies: { ejs } }, null, 2)}\n`;
const BASE_LOCK = lockfile({ version: "3.1.6", integrity: registry["ejs@3.1.6"]!.dist.integrity!, jakeRange: "^10.6.1" });
const baseFiles: Record<string, string> = { "package-lock.json": BASE_LOCK, "package.json": packageJson("3.1.6") };
const readBase = async (path: string) => baseFiles[path] ?? null;

describe("repairNpmLockfiles", () => {
  it("replaces a fabricated integrity hash and stale dependency range with registry values (ejs 3.1.7)", async () => {
    // Exactly what Kido committed: new version and URL, invented hash, ejs 3.1.6's jake range.
    const modelLock = lockfile({ version: "3.1.7", integrity: FABRICATED_INTEGRITY, jakeRange: "^10.6.1" });
    const result = await repairNpmLockfiles(
      [{ path: "package.json", content: packageJson("3.1.7") }, { path: "package-lock.json", content: modelLock }],
      readBase,
      fakeRegistry,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files[0]).toEqual({ path: "package.json", content: packageJson("3.1.7") });
    const repaired = result.files[1]!.content;
    expect(repaired).not.toContain(FABRICATED_INTEGRITY);
    expect(repaired).toBe(lockfile({ version: "3.1.7", integrity: EJS_317_INTEGRITY, jakeRange: "^10.8.5" }));
    expect(result.repaired).toEqual(["ejs@3.1.7 (integrity, dependencies)"]);
  });

  it("commits a lockfile that already matches the registry byte-for-byte and only checks changed entries", async () => {
    const correct = lockfile({ version: "3.1.7", integrity: EJS_317_INTEGRITY, jakeRange: "^10.8.5" });
    const fetcher = vi.fn(fakeRegistry);
    const result = await repairNpmLockfiles(
      [{ path: "package.json", content: packageJson("3.1.7") }, { path: "package-lock.json", content: correct }],
      readBase,
      fetcher,
    );
    expect(result).toEqual({ ok: true, repaired: [], files: [{ path: "package.json", content: packageJson("3.1.7") }, { path: "package-lock.json", content: correct }] });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("ejs", "3.1.7");
  });

  it("refuses when the registry-declared dependency range is not satisfied by the locked tree", async () => {
    const modelLock = lockfile({ version: "3.1.7", integrity: FABRICATED_INTEGRITY, jakeRange: "^10.6.1", jakeVersion: "10.8.2" });
    const base = lockfile({ version: "3.1.6", integrity: registry["ejs@3.1.6"]!.dist.integrity!, jakeRange: "^10.6.1", jakeVersion: "10.8.2" });
    const result = await repairNpmLockfiles([{ path: "package-lock.json", content: modelLock }], async () => base, fakeRegistry);
    expect(result).toEqual({ ok: false, reason: expect.stringContaining("ejs@3.1.7 needs jake@^10.8.5 but the lockfile has jake@10.8.2") });
  });

  it("refuses a version that does not exist on the registry", async () => {
    const modelLock = lockfile({ version: "3.1.99", integrity: FABRICATED_INTEGRITY, jakeRange: "^10.6.1" });
    const result = await repairNpmLockfiles([{ path: "package-lock.json", content: modelLock }], readBase, fakeRegistry);
    expect(result).toEqual({ ok: false, reason: "ejs@3.1.99 in package-lock.json does not exist on the npm registry." });
  });

  it("refuses a changed entry that resolves outside the npm registry", async () => {
    const modelLock = lockfile({ version: "3.1.7", integrity: FABRICATED_INTEGRITY, jakeRange: "^10.6.1" })
      .replace("https://registry.npmjs.org/ejs/-/ejs-3.1.7.tgz", "https://evil.example/ejs-3.1.7.tgz");
    const result = await repairNpmLockfiles([{ path: "package-lock.json", content: modelLock }], readBase, fakeRegistry);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain("https://evil.example");
  });

  it("fails closed when the registry cannot be reached", async () => {
    const modelLock = lockfile({ version: "3.1.7", integrity: FABRICATED_INTEGRITY, jakeRange: "^10.6.1" });
    const result = await repairNpmLockfiles([{ path: "package-lock.json", content: modelLock }], readBase, async () => {
      throw new Error("npm registry returned 503 for ejs@3.1.7");
    });
    expect(result).toEqual({ ok: false, reason: "Bankai could not verify package-lock.json against the npm registry (npm registry returned 503 for ejs@3.1.7)." });
  });

  it("refuses an unparsable lockfile", async () => {
    const result = await repairNpmLockfiles([{ path: "web/package-lock.json", content: "{ not json" }], readBase, fakeRegistry);
    expect(result).toEqual({ ok: false, reason: "The changed lockfile web/package-lock.json is not valid JSON." });
  });

  it("realigns the root entry with package.json and checks the root's dependency edges", async () => {
    // The model bumped package.json and the ejs entry but left the root entry at 3.1.6.
    const modelLock = lockfile({ version: "3.1.7", integrity: EJS_317_INTEGRITY, jakeRange: "^10.8.5" }, "3.1.6");
    const result = await repairNpmLockfiles(
      [{ path: "package.json", content: packageJson("3.1.7") }, { path: "package-lock.json", content: modelLock }],
      readBase,
      fakeRegistry,
    );
    expect(result.ok && result.files[1]!.content).toBe(lockfile({ version: "3.1.7", integrity: EJS_317_INTEGRITY, jakeRange: "^10.8.5" }));

    // package.json asks for a version the lockfile does not hold: npm ci would refuse it.
    const mismatch = await repairNpmLockfiles(
      [{ path: "package.json", content: packageJson("^3.2.0") }, { path: "package-lock.json", content: modelLock }],
      readBase,
      fakeRegistry,
    );
    expect(mismatch).toEqual({ ok: false, reason: expect.stringContaining("the project needs ejs@^3.2.0 but the lockfile has ejs@3.1.7") });
  });

  it("passes other files and deletions through untouched", async () => {
    const fetcher = vi.fn(fakeRegistry);
    const files = [{ path: "src/app.js", content: "x" }, { path: "old/package-lock.json", content: "", delete: true }];
    expect(await repairNpmLockfiles(files, readBase, fetcher)).toEqual({ ok: true, files, repaired: [] });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("adds dependencies a bumped version newly needs (axios 0.21.1 -> 0.30.0)", async () => {
    const axios = (version: string, deps: Record<string, string>): NpmVersionManifest => ({
      name: "axios", version, license: "MIT", dependencies: deps,
      dist: { tarball: `https://registry.npmjs.org/axios/-/axios-${version}.tgz`, integrity: `sha512-axios${version}` },
    });
    const reg: Record<string, NpmVersionManifest> = {
      "axios@0.21.1": axios("0.21.1", { "follow-redirects": "^1.10.0" }),
      "axios@0.30.0": axios("0.30.0", { "follow-redirects": "^1.15.4", "form-data": "^4.0.0", "proxy-from-env": "^1.1.0" }),
      "follow-redirects@1.15.9": { name: "follow-redirects", version: "1.15.9", license: "MIT", dist: { tarball: "https://registry.npmjs.org/follow-redirects/-/follow-redirects-1.15.9.tgz", integrity: "sha512-fr" } },
      "form-data@4.0.1": { name: "form-data", version: "4.0.1", license: "MIT", dependencies: { asynckit: "^0.4.0" }, dist: { tarball: "https://registry.npmjs.org/form-data/-/form-data-4.0.1.tgz", integrity: "sha512-fd" } },
      "proxy-from-env@1.1.0": { name: "proxy-from-env", version: "1.1.0", license: "MIT", dist: { tarball: "https://registry.npmjs.org/proxy-from-env/-/proxy-from-env-1.1.0.tgz", integrity: "sha512-pfe" } },
      "asynckit@0.4.0": { name: "asynckit", version: "0.4.0", license: "MIT", dist: { tarball: "https://registry.npmjs.org/asynckit/-/asynckit-0.4.0.tgz", integrity: "sha512-ak" } },
    };
    const published: Record<string, string[]> = { "form-data": ["3.0.1", "4.0.0", "4.0.1"], "proxy-from-env": ["1.1.0"], asynckit: ["0.4.0"] };
    const resolver = vi.fn(async (name: string, range: string) => {
      return pickVersion({ versions: Object.fromEntries((published[name] ?? []).map((v) => [v, {}])) }, range);
    });
    const entry = (m: NpmVersionManifest, flags: Record<string, unknown> = {}) => ({
      version: m.version, resolved: m.dist.tarball, integrity: m.dist.integrity, ...flags, license: m.license, ...(m.dependencies ? { dependencies: m.dependencies } : {}),
    });
    const lock = (axiosVersion: string, extra: Record<string, unknown> = {}) => `${JSON.stringify({
      name: "app", version: "1.0.0", lockfileVersion: 3, requires: true,
      packages: {
        "": { name: "app", version: "1.0.0", dependencies: { axios: axiosVersion } },
        "node_modules/axios": entry(reg[`axios@${axiosVersion}`]!),
        "node_modules/follow-redirects": entry(reg["follow-redirects@1.15.9"]!),
        ...extra,
      },
    }, null, 2)}\n`;
    const base = lock("0.21.1");
    // The model bumped axios correctly but added none of its new dependencies.
    const modelLock = lock("0.30.0");
    const appBase = async (p: string) => (p === "package.json" ? JSON.stringify({ name: "app", dependencies: { axios: "0.30.0" } }) : base);
    const result = await repairNpmLockfiles([{ path: "package-lock.json", content: modelLock }], appBase, async (n, v) => reg[`${n}@${v}`] ?? null, resolver);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const expected = `${JSON.stringify({
      name: "app", version: "1.0.0", lockfileVersion: 3, requires: true,
      packages: {
        "": { name: "app", version: "1.0.0", dependencies: { axios: "0.30.0" } },
        "node_modules/asynckit": entry(reg["asynckit@0.4.0"]!),
        "node_modules/axios": entry(reg["axios@0.30.0"]!),
        "node_modules/follow-redirects": entry(reg["follow-redirects@1.15.9"]!),
        "node_modules/form-data": entry(reg["form-data@4.0.1"]!),
        "node_modules/proxy-from-env": entry(reg["proxy-from-env@1.1.0"]!),
      },
    }, null, 2)}\n`;
    expect(result.files[0]!.content).toBe(expected);
    expect(result.repaired).toEqual(["asynckit@0.4.0 (added)", "form-data@4.0.1 (added)", "proxy-from-env@1.1.0 (added)"]);

    // Nothing on the registry satisfies the range: refuse rather than guess.
    const none = await repairNpmLockfiles([{ path: "package-lock.json", content: modelLock }], appBase, async (n, v) => reg[`${n}@${v}`] ?? null, async () => null);
    expect(none).toEqual({ ok: false, reason: expect.stringContaining("satisfies") });
  });

  it("repairs a lockfileVersion 1 tree and keeps its formatting", async () => {
    const v1 = (integrity: string) => JSON.stringify({
      name: "legacy", version: "1.0.0", lockfileVersion: 1, requires: true,
      dependencies: {
        debug: { version: "4.3.4", resolved: "https://registry.npmjs.org/debug/-/debug-4.3.4.tgz", integrity: "sha512-debug", requires: { ms: "2.1.2" },
          dependencies: { ms: { version: "2.1.3", resolved: "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz", integrity } } },
      },
    }, null, 4).replace(/\n/g, "\r\n");
    const base = v1(registry["ms@2.1.3"]!.dist.integrity!).replace(/2\.1\.3/g, "2.1.2");
    const result = await repairNpmLockfiles([{ path: "package-lock.json", content: v1("sha512-invented") }], async () => base, fakeRegistry);
    // debug still asks for ms 2.1.2 exactly, so the nested 2.1.3 breaks the tree.
    expect(result).toEqual({ ok: false, reason: expect.stringContaining("debug@4.3.4 needs ms@2.1.2 but the lockfile has ms@2.1.3") });

    const loose = (content: string) => content.replace('"ms": "2.1.2"\r\n', '"ms": "^2.1.1"\r\n');
    const fixed = await repairNpmLockfiles([{ path: "package-lock.json", content: loose(v1("sha512-invented")) }], async () => loose(base), fakeRegistry);
    expect(fixed).toEqual({ ok: true, repaired: ["ms@2.1.3 (integrity)"], files: [{ path: "package-lock.json", content: loose(v1(registry["ms@2.1.3"]!.dist.integrity!)) }] });
  });
});
