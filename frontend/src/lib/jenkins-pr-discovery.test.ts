import { expect, it, vi } from "vitest";
import { discoverRemediationJob } from "./jenkins-pr-discovery";

it("waits for the PR child and rejects a same-named job outside its repository", async () => {
  const scan = vi.fn().mockResolvedValue({});
  const child = { name: "PR-12", url: "https://jenkins/job/repo/job/PR-12/" };
  const list = vi.fn().mockResolvedValueOnce([{ ...child, url: "https://jenkins/job/other/job/PR-12/" }]).mockResolvedValueOnce([child]);
  const result = await discoverRemediationJob({ pipelineUrl: "https://jenkins/job/repo/", pr: 12, scan, list,
    cancelled: () => false, wait: async () => {}, attempts: 2 });
  expect(result).toEqual(child);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenCalledTimes(2);
});

it("does not submit work when discovery is cancelled", async () => {
  const list = vi.fn();
  await expect(discoverRemediationJob({ pipelineUrl: "https://jenkins/job/repo/", pr: 12,
    scan: async () => {}, list, cancelled: () => true })).rejects.toThrow("stopped");
  expect(list).not.toHaveBeenCalled();
});
