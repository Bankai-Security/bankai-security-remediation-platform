// What Bankai can tell about how a repository is built and run, for one commit. It holds names, never values: no script
// text, no setting's value, no file contents. Everything in it is a guess until a person approves it.
import { z } from "zod";

/** Goes up when the same commit would give a different profile. */
export const PROFILER_VERSION = 2;
export const MAX_APPS = 50;
export const MAX_ROUTES = 200;
export const MAX_SETTINGS = 200;
export const MAX_INPUTS = 20;

const short = z.string().max(300);
/** A value and the file or rule it comes from. */
const inferred = <T extends z.ZodType>(value: T) => z.object({ value, from: short });
const command = inferred(short).nullable();

const appSchema = z.object({
  /** The folder, "." for the repository itself. */
  root: short,
  ecosystem: z.enum(["node", "python", "other"]),
  name: short,
  supported: z.boolean(),
  /** Why it is not supported. */
  reason: short.nullable(),
  framework: inferred(short).nullable(),
  /** The language version, as the repository writes it. Often a range. */
  runtime: inferred(short).nullable(),
  /** One version Bankai would run it with. Null when none fits, and then `versionProblem` says why. */
  version: inferred(short).nullable().default(null),
  versionProblem: short.nullable().default(null),
  install: command,
  build: command,
  start: command,
  test: command,
  port: inferred(z.number().int().min(1).max(65_535)).nullable(),
  /** Databases and queues it seems to need. */
  services: z.array(z.object({ name: short, from: short })).max(20),
  /** Settings the code reads. Only their names. */
  settings: z.array(z.object({ name: short, from: short, optional: z.boolean(), secret: z.boolean() })).max(MAX_SETTINGS),
  routes: z.array(z.object({
    method: short, path: short, file: short, line: z.number().int().min(1),
    /** Whether `path` is the full address. If not, a prefix may be missing in front of it. */
    mounted: z.boolean().default(false),
    /** Names the code reads from the request. Not their values, and not every one. */
    inputs: z.array(z.object({ name: short, in: z.enum(["query", "body"]) })).max(MAX_INPUTS).default([]),
  })).max(MAX_ROUTES),
  /** What a person has to add before it could run. */
  missing: z.array(z.enum(["start", "port", "lockfile", "runtime"])).max(4),
});

export const repoProfileSchema = z.object({
  version: z.number().int(),
  monorepo: z.boolean(),
  apps: z.array(appSchema).max(MAX_APPS),
  /** Set when the repository was too large to read whole, so that a gap is not taken for an answer. */
  incomplete: short.nullable(),
});

export type RepoProfile = z.infer<typeof repoProfileSchema>;
export type ProfiledApp = z.infer<typeof appSchema>;
export type Inferred<T> = { value: T; from: string };
