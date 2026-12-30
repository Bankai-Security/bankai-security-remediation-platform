import { beforeEach, describe, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: { create: vi.fn(), list: vi.fn(), connect: vi.fn() } }));
vi.mock("railway", () => ({ Sandbox: api, SandboxFailedError: class extends Error {} }));
const { withMachine } = await import("./machine.js");

let sandbox: Record<string, any>;
beforeEach(() => {
  vi.unstubAllEnvs();
  sandbox = { id: "box", networkIsolation: "ISOLATED", files: { write: vi.fn(async () => undefined), stat: vi.fn(async () => ({ size: 9 })), read: vi.fn(async () => "text") }, exec: vi.fn(async () => ({ exitCode: 3, stdout: "a", stderr: "b", timedOut: false })), destroy: vi.fn(async () => undefined) };
  api.create.mockReset().mockResolvedValue(sandbox);
  api.list.mockReset().mockResolvedValue([]);
});
const configure = () => { for (const [name, value] of Object.entries({ SCAN_SANDBOX_TOKEN: "made-up", SCAN_SANDBOX_ENVIRONMENT_ID: "scan-env", SCAN_SANDBOX_IMAGE: "ghcr.io/acme/scan:1" })) vi.stubEnv(name, value); };

describe("the machine of a live test", () => {
  it("never runs an app without a sandbox", async () => {
    const use = vi.fn();
    await expect(withMachine(use)).rejects.toThrow("none is configured");
    expect(use).not.toHaveBeenCalled();
  });

  it("has no private network, token or settings, and is always destroyed", async () => {
    configure();
    expect(await withMachine((machine) => machine.run("id", 5))).toEqual({ code: 3, output: "ab" });
    expect(api.create.mock.calls[0]![0]).toMatchObject({ networkIsolation: "ISOLATED", environmentId: "scan-env" });
    expect(api.create.mock.calls[0]![0]).not.toHaveProperty("env");
    expect(sandbox.exec.mock.calls[0][1]).not.toHaveProperty("env");
    await expect(withMachine(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(sandbox.destroy).toHaveBeenCalledTimes(2);
  });

  it("reads no file that is too large", async () => {
    configure();
    expect(await withMachine((machine) => machine.read("/a", 9))).toBe("text");
    await expect(withMachine((machine) => machine.read("/a", 8))).rejects.toThrow("too large");
  });

  it.each([
    ["is on a private network", () => { sandbox.networkIsolation = "PRIVATE"; }, "not isolated"],
    ["does not answer in time", () => { sandbox.exec.mockResolvedValue({ exitCode: -1, stdout: "", stderr: "", timedOut: true }); }, "did not answer"],
  ])("fails when it %s", async (_name, break_, message) => {
    configure();
    break_();
    await expect(withMachine((machine) => machine.run("id", 5))).rejects.toThrow(message);
    expect(sandbox.destroy).toHaveBeenCalledOnce();
  });
});
