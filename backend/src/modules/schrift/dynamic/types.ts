// What the runner is asked to run, and what it reports. It never says that an app is safe, or that a test passed.

/** One approved app. Everything in it comes from a person's approval, never from a profile's guesses. */
export interface AppToRun {
  /** The folder in the repository, "." for the repository itself. */
  root: string;
  ecosystem: "node" | "python";
  version: string | null;
  install: string | null;
  build: string | null;
  start: string;
  port: number;
  /** Databases and queues to start beside it, by the profile's names. */
  services: string[];
  /** Made-up values a person entered. */
  settings: Array<{ name: string; value: string }>;
  /** Names of all settings the code reads, so that database addresses can be filled in. */
  reads: string[];
}

export type RunStep = "prepare" | "services" | "install" | "build" | "start";

export interface AppRun {
  root: string;
  ecosystem: "node" | "python";
  version: string | null;
  /** "ran": it was installed, started, answered over HTTP, and was stopped. Nothing else is known about it. */
  outcome: "ran" | "could_not_test";
  /** Where it ended. Null when it ran. */
  step: RunStep | null;
  /** Why it could not be tested. Always set in that case. */
  reason: string | null;
  /** The status of its first answer. Any status means that it runs. */
  httpStatus: number | null;
  /** The end of the last step's output. Written by the app: untrusted text. */
  log: string;
  /** Settings Bankai filled in itself. Names only. */
  filledIn: string[];
  seconds: number;
}

export interface LiveRun { commitSha: string; apps: AppRun[]; seconds: number }
