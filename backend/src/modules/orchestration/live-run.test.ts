import { describe, expect, it } from "vitest";
import { approvedApps } from "./live-run.js";
import type { ApprovedApp, StoredProfile } from "./repository-profile.js";

const approved: ApprovedApp = { root: ".", ecosystem: "node", version: "22", install: "npm ci", build: null, start: "node other.js", test: null, port: 4000, services: [], settings: [{ name: "KEY", value: "made-up" }] };
const stored = (approval: StoredProfile["approval"]) => ({
  id: "p", commitSha: "a".repeat(40), createdAt: "", approval,
  profile: { version: 2, monorepo: false, incomplete: null, apps: [{ root: ".", ecosystem: "node", start: { value: "npm start", from: "package.json" }, settings: [{ name: "KEY" }, { name: "PORT" }] }, { root: "admin", ecosystem: "node", settings: [] }] },
}) as unknown as StoredProfile;

describe("choosing what to run", () => {
  it("runs what was approved, not what was guessed", () => {
    expect(approvedApps(stored({ apps: [approved], approvedAt: "2026-12-30" }))).toEqual([
      { root: ".", ecosystem: "node", version: "22", install: "npm ci", build: null, start: "node other.js", port: 4000, services: [], settings: [{ name: "KEY", value: "made-up" }], reads: ["KEY", "PORT"] },
    ]);
  });

  it("runs nothing without an approval", () => {
    for (const nothing of [null, stored(null), stored({ apps: [], approvedAt: "2026-12-30" })]) expect(() => approvedApps(nothing)).toThrow("approved");
  });
});
