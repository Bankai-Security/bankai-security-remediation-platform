import type { Route } from "./requests.js";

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
  /** Databases and queues the code uses, but nobody allowed. What needs them cannot work in the test. */
  notAllowed: string[];
  /** Made-up values a person entered. */
  settings: Array<{ name: string; value: string }>;
  /** Names of all settings the code reads, so that database addresses can be filled in. */
  reads: string[];
  /** Addresses from the profile. They only become requests to the app itself. */
  routes: Route[];
  login: LoginSetup | null;
  /** Whether a recorder may run inside the app, to see which code answers each route. */
  trace: boolean;
}

/** How to sign in with a made-up account that a person entered. The app starts empty, so most need the sign-up first. */
export interface LoginSetup {
  path: string;
  format: "json" | "form";
  fields: Array<{ name: string; value: string }>;
  /** Which of the fields is the password. */
  passwordField: string;
  signup: { path: string; /** Sent beside the login's own fields. */ fields: Array<{ name: string; value: string }> } | null;
}

export type RunStep = "prepare" | "services" | "install" | "build" | "start";

export interface AppRun {
  root: string;
  ecosystem: "node" | "python";
  version: string | null;
  /** "ran": it was installed, started, answered over HTTP, and was stopped. What was tested is in `test`. */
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
  /** Null when it did not run, or no test was asked for. */
  test: TestRun | null;
  /** What unexpected values did to its routes. Null when it did not run, or no test was asked for. */
  api: ApiRun | null;
  /** Null when the app was not tested, or has no OpenAPI description. */
  described: Described | null;
  /** What a real browser saw. Null when the app was not tested. */
  browser: BrowserRun | null;
  /** Which code answered each route. Null when nobody asked for it, or the app was not tested. */
  trace: TraceRun | null;
  seconds: number;
}

/** It says nothing about security, and a run without it is not worse tested. */
export interface TraceRun {
  status: "complete" | "partial" | "failed";
  reason: string | null;
  /** Lines that ran for this route and not for an address that no app has. Files are named from the top of the repository. */
  routes: Array<{ method: string; path: string; code: Array<{ file: string; lines: Array<[number, number]> }> }>;
}

export interface BrowserRun {
  tool: "playwright";
  version: string;
  /** As for ZAP: "complete" means that it finished, not that the app is safe. */
  status: "complete" | "partial" | "failed";
  reason: string | null;
  /** Pages that opened. An app may have none. */
  pages: number;
  /** Routes that only the pages' own requests showed. They count as known. */
  added: number;
  problems: Problem[];
}

/** What the app's own OpenAPI description added to the routes known from the code. */
export interface Described {
  /** Files in the app's folder, or addresses of the running app. */
  from: string[];
  /** Files that look like a description and could not be read. */
  unreadable: string[];
  /** Routes the code did not show, and the running app has. They count as known. */
  added: number;
  /** Described routes the running app did not show to exist. They were not tested. */
  unconfirmed: number;
  /** Whether there was more than Bankai looks at. */
  cut: boolean;
}

export interface TestRun {
  tool: "zap";
  version: string;
  /** "complete" means that ZAP finished, not that the app is safe. "partial" and "failed" always have a reason. */
  status: "complete" | "partial" | "failed";
  reason: string | null;
  /** How much of the app was reached: routes known from the code, those that answered, those that asked for a login
   *  (also after logging in, when there is one), and those that
   *  gave nothing but server errors. The last kind does not count as answered. */
  routes: { known: number; answered: number; behindLogin: number; failing: number };
  /** Null when no login was set up. `opened`: routes that asked for a login or gave a
   *  server error without one, and answered once Bankai had logged in. */
  login: { ok: boolean; opened: number } | null;
  problems: Problem[];
}

export interface ApiRun {
  tool: "schemathesis";
  version: string;
  /** As for ZAP: "complete" means that it finished, not that the app is safe. */
  status: "complete" | "partial" | "failed";
  reason: string | null;
  /** Routes that got unexpected values and that work with ordinary ones, of the routes known from the code. */
  routes: { known: number; tested: number };
  problems: Problem[];
}

/** Something ZAP or Schemathesis reported. Its texts quote the app and are untrusted. */
export interface Problem {
  /** The same for the same rule, address and input, also in a later test. */
  fingerprint: string;
  rule: string;
  title: string;
  severity: "High" | "Medium" | "Low";
  confidence: "High" | "Medium" | "Low";
  cwe: string | null;
  method: string;
  path: string;
  input: string | null;
  attack: string | null;
  evidence: string | null;
  description: string;
  solution: string;
  /** Where the route is written, when it is known. */
  file: string | null;
  line: number | null;
  /** How often it was seen. */
  places: number;
}

export interface LiveRun { commitSha: string; apps: AppRun[]; seconds: number }
