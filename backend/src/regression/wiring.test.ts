import { existsSync, readFileSync } from "node:fs";
import express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { jobs, resetWorld, rpcs, workers } from "./harness.js";

vi.mock("bullmq", async () => (await import("./harness.js")).bullmqFake);
vi.mock("ioredis", async () => (await import("./harness.js")).ioredisFake);
vi.mock("@arcjet/node", async () => (await import("./harness.js")).arcjetFake);

beforeEach(resetWorld);

describe("the API", () => {
  it("has the same routes, each behind the same checks", async () => {
    // Express does not say where a router is mounted, so note it as the app is built.
    const mounts: Array<{ parent: unknown; path: string; handlers: any[] }> = [];
    const prototype = express.Router as unknown as { prototype: { use: (...args: any[]) => unknown } };
    const use = prototype.prototype.use;
    const spy = vi.spyOn(prototype.prototype, "use").mockImplementation(function (this: unknown, ...args: any[]) {
      const path = typeof args[0] === "string" ? args[0] : "/";
      mounts.push({ parent: this, path, handlers: args.flat().filter((item) => typeof item === "function") });
      return use.apply(this, args);
    });
    const { createApp } = await import("../app.js");
    const app = createApp() as any;
    spy.mockRestore();

    const routes: string[] = [];
    const anonymous = (name: string) => (name && name !== "<anonymous>" ? name : "handler");
    const walk = (router: any, prefix: string, guards: string[]) => {
      let own = [...guards];
      for (const layer of router.stack) {
        if (layer.route) {
          const handlers = layer.route.stack.map((item: any) => anonymous(item.handle.name));
          for (const method of Object.keys(layer.route.methods)) routes.push(`${method.toUpperCase()} ${(prefix + layer.route.path).replace(/\/+$/, "") || "/"} < ${[...own, ...handlers].join(" ")}`);
        } else if (layer.handle.stack) {
          const mount = mounts.find((item) => item.parent === router && item.handlers.includes(layer.handle));
          walk(layer.handle, `${prefix}${mount?.path === "/" ? "" : mount?.path}`, own);
        } else if (["requireAuth", "baselineProtect", "loadProject", "loadOrg", "originCheck"].includes(layer.handle.name)) own = [...own, layer.handle.name];
      }
    };
    walk(app.router, "", []);
    expect(routes.length).toBeGreaterThan(50);
    await expect(`${routes.sort().join("\n")}\n`).toMatchFileSnapshot("./api-routes.txt");
  }, 30_000);
});

describe("the queues", () => {
  it("keep their names, job names, ids and retention", async () => {
    const queue = await import("../lib/queue.js");
    vi.useFakeTimers({ now: 1_000 });
    await queue.enqueueRepoScan({ scanId: "s", projectId: "p", triggerType: "manual" }, "manual-s");
    await queue.enqueueFixPr({ ticketId: "t", projectId: "p" });
    await queue.enqueueFixPrResume({ ticketId: "t", projectId: "p" }, 5);
    await queue.enqueueJenkinsRetry({ ticketId: "t", projectId: "p", runId: "r", retryCount: 1, failureLog: "log" });
    vi.useRealTimers();
    const [hour, day] = [3600, 86_400];
    expect(jobs.map(({ queue: name, name: job, options }) => ({ name, job, ...options }))).toEqual([
      { name: "repo-scan", job: "scan", jobId: "manual-s", removeOnComplete: { age: day }, removeOnFail: { age: 7 * day } },
      { name: "fix-pr", job: "fix-pr", jobId: "fix-pr-t", removeOnComplete: { age: day }, removeOnFail: { age: 7 * day } },
      { name: "fix-pr", job: "fix-pr", delay: 5, removeOnComplete: { age: day }, removeOnFail: { age: 7 * day } },
      { name: "jenkins-retry", job: "retry", jobId: "jenkins-retry-r-ci-1-1000", removeOnComplete: { age: hour }, removeOnFail: { age: day } },
    ]);
  });

  it("are each read by one worker, which also runs the timers", async () => {
    rpcs.claim_pipeline_evidence = () => [];
    const timers = vi.spyOn(globalThis, "setInterval").mockReturnValue({ unref() {} } as never);
    await import("../worker.js");
    const delays = timers.mock.calls.map(([, delay]) => delay);
    timers.mockRestore();
    expect(workers.map(({ queue, processor, options }) => [queue, processor.name, options.concurrency])).toEqual([
      ["repo-scan", "processRepoScanJob", 1], ["fix-pr", "processFixPrJob", 2], ["jenkins-retry", "processJenkinsRetryJob", 1],
    ]);
    expect(delays).toEqual([60_000, 15_000, 60_000]);
  }, 30_000);
});

// Railway starts `dist/worker.js` and `dist/server.js` from its own settings, which this repository does not hold.
it("keeps the entry points Railway starts", () => {
  const text = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  for (const entry of ["../server.ts", "../worker.ts"]) expect(existsSync(new URL(entry, import.meta.url))).toBe(true);
  expect(JSON.parse(text("../../tsconfig.json")).compilerOptions).toMatchObject({ rootDir: "./src", outDir: "./dist" });
  const dockerfile = text("../../Dockerfile");
  expect(dockerfile).toContain("WORKDIR /app");
  expect(dockerfile).toContain('CMD ["node", "dist/server.js"]');
  expect(dockerfile).toContain("/healthz");
});
