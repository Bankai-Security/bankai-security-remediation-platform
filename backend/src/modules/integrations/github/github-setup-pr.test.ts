import { afterEach, expect, it, vi } from "vitest";
import { findOpenPullRequestByBranchPrefix } from "./github.js";

afterEach(() => vi.unstubAllGlobals());

const pr = (number: number, ref: string, headRepo = "o/r") => ({ number, html_url: `https://github.com/o/r/pull/${number}`, state: "open",
  head: { ref, sha: "a".repeat(40), repo: { full_name: headRepo } }, base: { repo: { full_name: "o/r" } } });

it("finds an open Bankai setup PR from this repository and ignores forks and other branches", async () => {
  const fetchMock = vi.fn(async () => Response.json([pr(1, "feature/x"), pr(2, "bankai/setup-abc", "fork/r"), pr(3, "bankai/setup-def")]));
  vi.stubGlobal("fetch", fetchMock);
  const found = await findOpenPullRequestByBranchPrefix({ repo: "o/r", token: "t" }, ["bankai/setup-"], "main");
  expect(found?.number).toBe(3);
  expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("state=open");
});

it("returns null when no setup PR is open", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([pr(1, "feature/x")])));
  expect(await findOpenPullRequestByBranchPrefix({ repo: "o/r", token: "t" }, ["bankai/setup-"])).toBeNull();
});
