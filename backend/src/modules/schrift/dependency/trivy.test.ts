import { describe, expect, it } from "vitest";
import { SCAN_HOSTS } from "../core/scan-network.js";
import { refusingMavenServer, TRIVY_CONFIG } from "./trivy.js";

describe("Trivy and Maven servers", () => {
  it("recognises a server that was asked too much, and nothing else", () => {
    const message = "trivy exited 1: 2026-12-30T14:06:45Z\tFATAL\tError\tremote Maven repository returned 429 Too Many Requests for https://repo.maven.apache.org/maven2/a/b.pom. Retry-After: 1800.";
    expect(refusingMavenServer(new Error(message))).toBe("repo.maven.apache.org");
    for (const other of ["trivy exited 1: failed to download vulnerability DB: 429 Too Many Requests", "trivy exited 137", ""]) expect(refusingMavenServer(new Error(other))).toBeNull();
    expect(refusingMavenServer("text")).toBeNull();
  });

  it("asks Maven Central first, and only servers that a scan may reach", () => {
    const targets = [...TRIVY_CONFIG.matchAll(/^ {10}- https:\/\/([^/]+)/gm)].map((match) => match[1]!);
    expect(targets[0]).toBe("repo.maven.apache.org");
    expect(targets).toHaveLength(2);
    for (const host of targets) expect(SCAN_HOSTS.has(host)).toBe(true);
  });
});
