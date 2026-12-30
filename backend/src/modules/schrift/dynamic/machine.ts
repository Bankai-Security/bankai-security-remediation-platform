// The machine apps run on: a Railway sandbox that exists for one run. It gets no token, no settings and no private network.
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { Sandbox } from "railway";
import { logger } from "../../../lib/logger.js";
import { destroyLeftovers, sandboxSettings } from "../core/sandbox.js";

export interface Machine {
  /** Runs a shell command as root. Output of both streams, cut at 64 KB. */
  run(command: string, seconds: number): Promise<{ code: number; output: string }>;
  write(path: string, text: string): Promise<void>;
  /** Fails when the file is larger than `limit` bytes. */
  read(path: string, limit: number): Promise<string>;
  upload(path: string, file: string): Promise<void>;
}

/** Gives `use` a new machine and always destroys it. Without the sandbox settings it fails: an app never runs in the backend. */
export async function withMachine<T>(use: (machine: Machine) => Promise<T>): Promise<T> {
  const settings = sandboxSettings();
  if (!settings) throw new Error("Live tests need a sandbox, and none is configured.");
  const client = { token: settings.token, authType: "project-token" as const, environmentId: settings.environmentId };
  await destroyLeftovers(client);
  // Railway's own image, because it comes with Docker.
  const sandbox = await Sandbox.create({ ...client, networkIsolation: "ISOLATED", destroyAfterIdleMinutes: 5, resources: { cpu: 4, memoryGB: 8 } });
  try {
    if (sandbox.networkIsolation !== "ISOLATED") throw new Error("The live test's sandbox is not isolated.");
    return await use({
      run: async (command, seconds) => {
        const result = await sandbox.exec(command, { timeoutSec: seconds, maxOutputBytes: 64 * 1024 });
        if (result.timedOut || result.exitCode === null) throw new Error("The live test's machine did not answer in time.");
        return { code: result.exitCode, output: `${result.stdout}${result.stderr}` };
      },
      write: async (path, text) => { await sandbox.files.write(path, text); },
      read: async (path, limit) => {
        if ((await sandbox.files.stat(path)).size > limit) throw new Error("A file of the live test is too large.");
        return await sandbox.files.read(path, { length: limit });
      },
      upload: async (path, file) => { await sandbox.files.write(path, () => Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>); },
    });
  } finally {
    // It also destroys itself after five idle minutes.
    await sandbox.destroy().catch((err: unknown) => logger.error({ err, sandboxId: sandbox.id }, "Could not destroy a live test's sandbox"));
  }
}
