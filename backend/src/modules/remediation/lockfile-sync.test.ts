import { beforeEach, describe, expect, it, vi } from "vitest";

const runnerEnv = vi.hoisted(() => ({ url: "http://runner.railway.internal:8080" as string | undefined }));
vi.mock("../../env.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../env.js")>();
  return {
    env: new Proxy(original.env, {
      get: (target, key) => {
        if (key === "LOCKFILE_RUNNER_URL") return runnerEnv.url;
        if (key === "LOCKFILE_RUNNER_TOKEN") return "r".repeat(40);
        return target[key as keyof typeof target];
      },
    }),
  };
});

const { mergeRunnerFiles, runnerNote, syncLockfiles, touchesDependencies } = await import("./lockfile-sync.js");

const creds = { token: "gh-token", repo: "acme/app" } as Parameters<typeof syncLockfiles>[0]["creds"];
const fetchMock = vi.fn<typeof fetch>();

function archive(): Response {
  return new Response(new Uint8Array([31, 139, 8, 0]), { status: 200 });
}

async function bodyOf(init: RequestInit | undefined): Promise<{ job: { changes: unknown[] }; archive: number[] }> {
  const bytes = Buffer.from(await new Response(init!.body as ReadableStream).arrayBuffer());
  const length = bytes.readUInt32BE(0);
  return { job: JSON.parse(bytes.subarray(4, 4 + length).toString()), archive: [...bytes.subarray(4 + length)] };
}

describe("lockfile sync", () => {
  beforeEach(() => {
    runnerEnv.url = "http://runner.railway.internal:8080";
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  it("leaves fixes without dependency files alone", async () => {
    const files = [{ path: "src/app.ts", content: "x" }, { path: "node_modules/a/package.json", content: "{}" }];
    expect(touchesDependencies(files)).toBe(false);
    expect(await syncLockfiles({ creds, baseSha: "abc", files, readBase: async () => null })).toEqual({ ok: true, files, note: null, lockfilesRebuilt: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("recognises manifests and lockfiles of every supported ecosystem", () => {
    for (const path of ["package.json", "web/pnpm-lock.yaml", "yarn.lock", "bun.lock", "pyproject.toml", "uv.lock", "requirements-dev.txt", "requirements/base.in", "Pipfile", "Cargo.lock", "svc/go.mod", "go.sum", "Gemfile", "app.gemspec", "composer.json", "packages.lock.json"]) {
      expect(touchesDependencies([{ path, content: "" }]), path).toBe(true);
    }
  });

  it("streams the base archive with the fix's changes and commits the runner's lockfiles instead of the model's", async () => {
    fetchMock.mockResolvedValueOnce(archive()).mockResolvedValueOnce(Response.json({
      ok: true,
      files: [{ path: "package-lock.json", content: "rebuilt" }, { path: "vendor/old.go", delete: true }],
      projects: [{ manager: "npm", lockfile: "package-lock.json", status: "regenerated", kept: ["follow-redirects@1.15.6"] }],
      notes: [],
    }));
    const files = [{ path: "package.json", content: "{\"dependencies\":{\"axios\":\"0.30.0\"}}" }, { path: "package-lock.json", content: "model-written" }];
    const result = await syncLockfiles({ creds, baseSha: "abc123", files, readBase: async () => null });

    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.github.com/repos/acme/app/tarball/abc123");
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(String(url)).toBe("http://runner.railway.internal:8080/v1/lockfiles");
    expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${"r".repeat(40)}`);
    expect(await bodyOf(init)).toEqual({ job: { changes: files }, archive: [31, 139, 8, 0] });
    expect(result).toEqual({
      ok: true,
      files: [files[0], { path: "package-lock.json", content: "rebuilt" }, { path: "vendor/old.go", content: "", delete: true }],
      note: expect.stringContaining("`package-lock.json`: rebuilt with npm; kept `follow-redirects@1.15.6`."),
      lockfilesRebuilt: true,
    });
  });

  it("refuses the fix with the runner's reason", async () => {
    fetchMock.mockResolvedValueOnce(archive()).mockResolvedValueOnce(Response.json({
      ok: false, reason: "npm could not rebuild package-lock.json for this change: ms 2.1.2 (the fix needs 2.1.3 or later).", projects: [], notes: [],
    }));
    const result = await syncLockfiles({ creds, baseSha: "abc", files: [{ path: "package-lock.json", content: "x" }], readBase: async () => null });
    expect(result).toEqual({ ok: false, reason: "npm could not rebuild package-lock.json for this change: ms 2.1.2 (the fix needs 2.1.3 or later)." });
  });

  it("fails closed when the runner is unreachable", async () => {
    fetchMock.mockResolvedValueOnce(archive()).mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(archive()).mockRejectedValueOnce(new TypeError("fetch failed"));
    const result = await syncLockfiles({ creds, baseSha: "abc", files: [{ path: "go.mod", content: "x" }], readBase: async () => null });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain("could not rebuild the lockfiles for this fix (fetch failed)");
    expect(fetchMock).toHaveBeenCalledTimes(4); // one retry after a dropped connection
  });

  it("retries once when the connection drops before the runner answers", async () => {
    fetchMock.mockResolvedValueOnce(archive()).mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(archive()).mockResolvedValueOnce(Response.json({ ok: true, files: [], projects: [], notes: [] }));
    const files = [{ path: "go.mod", content: "x" }];
    expect(await syncLockfiles({ creds, baseSha: "abc", files, readBase: async () => null })).toEqual({ ok: true, files, note: null, lockfilesRebuilt: false });
  });

  it("without a runner, repairs npm lockfiles and says which other lockfiles were not rebuilt", async () => {
    runnerEnv.url = undefined;
    const result = await syncLockfiles({ creds, baseSha: "abc", files: [{ path: "Cargo.toml", content: "x" }], readBase: async () => null });
    expect(result).toEqual({ ok: true, files: [{ path: "Cargo.toml", content: "x" }], note: expect.stringContaining("`Cargo.toml` was committed as the fix wrote it"), lockfilesRebuilt: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("describes every project in the pull request note", () => {
    const note = runnerNote({
      projects: [
        { manager: "Poetry", lockfile: "poetry.lock", status: "unchanged" },
        { manager: "pip", lockfile: "requirements.txt", status: "checked" },
        { manager: "NuGet", lockfile: "packages.lock.json", status: "unsupported", detail: "Bankai cannot rebuild NuGet lockfiles; it was committed as the fix wrote it." },
      ],
      notes: ["npm reported a peer-dependency conflict."],
    });
    expect(note).toContain("`poetry.lock`: checked with Poetry; no change was needed.");
    expect(note).toContain("`requirements.txt`: pip confirmed the requirements resolve.");
    expect(note).toContain("committed as the fix wrote it. CI will verify it.");
    expect(note).toContain("- npm reported a peer-dependency conflict.");
    expect(mergeRunnerFiles([{ path: "a", content: "1" }], [])).toEqual([{ path: "a", content: "1" }]);
  });
});
