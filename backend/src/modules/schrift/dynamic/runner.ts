// Installs, starts, tests and stops approved apps, one after the other, in Docker containers on a machine that is destroyed
// afterwards. Their code is hostile until shown otherwise. An app's own container has no way out of its network; during an
// install, only the package registries can be reached. Before any of its code runs, the runner tries both networks itself.
import { posix } from "node:path";
import { answers, BROWSER_IMAGE, BROWSER_VERSION, browserProblems, readBrowser, type BrowserResult } from "./browser.js";
import { addTo, besideAddress, readDescriptions } from "./described.js";
import { BROWSE, ESCAPE, FAILURES, LOGIN, PROBE, PROXY, RECORD_NODE, RECORD_PYTHON, SPEC, TRACE, VISIT } from "./guest-scripts.js";
import type { Machine } from "./machine.js";
import { LOGOUT, openPath, requestsFor, type Route, type TestRequest } from "./requests.js";
import { connectionSettings, service } from "./services.js";
import { ANSWER_LIMIT, LONG_HEADERS, openApi, problemsOf, readSchemathesis, type Failure, SCHEMATHESIS_CONFIG, SCHEMATHESIS_IMAGE, SCHEMATHESIS_VERSION } from "./schemathesis.js";
import type { ApiRun, AppRun, AppToRun, BrowserRun, Described, LiveRun, LoginSetup, Problem, RunStep, TestRun, TraceRun } from "./types.js";
import { readTrace } from "./trace.js";
import { readReport, scanEnded, ZAP_IMAGE, ZAP_VERSION, zapPlan } from "./zap.js";

/** Seconds each part may take. */
export const LIMITS = { total: 20 * 60, install: 8 * 60, build: 5 * 60, services: 90, start: 120, test: 7 * 60, api: 3 * 60, browser: 2 * 60, trace: 90 };
export type Limits = typeof LIMITS;

const HELPER = "node:22-alpine";
const HOME = "/home/app";
const LOG_BYTES = 6_000;

/** For code from the repository. */
const LOCKED = "--label bankai --init --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --cpus 2 --read-only --tmpfs /tmp:size=1g --dns 127.0.0.1";
/** For Bankai's own scripts. */
const HELPERS = "--label bankai --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 64 --memory 256m --read-only -v /job/bankai:/bankai:ro";
/** ZAP comes from a pinned image and runs only on the app's closed network. */
const SCANNER = "--label bankai --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 1024 --cpus 3 --memory 2g --dns 127.0.0.1 --log-driver none";
/** The same for Schemathesis. */
const API_TESTER = "--label bankai --init --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --cpus 2 --memory 1g --dns 127.0.0.1 --log-driver none -e HOME=/tmp -w /tmp";
/** The same for the browser, which runs the app's own pages. */
const BROWSER = "--label bankai --init --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --cpus 3 --memory 2g --shm-size 512m --dns 127.0.0.1 --log-driver none -e HOME=/tmp -w /tmp";
/** Database images start as root and then change to their own user. */
const SERVICE = "--label bankai --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETGID --cap-add SETUID --security-opt no-new-privileges --pids-limit 512 --memory 1g";

/** Drops what containers send to the machine itself, and what they send anywhere but their own bridge. A second lock beside Docker's. */
const FIREWALL = `table inet bankai {
  chain input { type filter hook input priority -5; iifname "bk-*" drop; }
  chain forward { type filter hook forward priority -5; iifname "bk-*" oifname != "bk-*" drop; }
}
`;

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const seconds = (since: number) => Math.round((Date.now() - since) / 1000);
/** Escape sequences and control characters out, so that a log can be stored and shown. */
// eslint-disable-next-line no-control-regex
const readable = (text: string) => text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(-LOG_BYTES);

class CouldNotTest extends Error {
  constructor(readonly step: RunStep, reason: string, readonly log = "") { super(reason); }
}

/** Runs each app of one commit. It rejects when the machine fails; an app that fails is reported as could not be tested. */
export async function runApps(machine: Machine, input: { archive: string; commitSha: string; apps: AppToRun[]; test: boolean }, limits: Limits = LIMITS): Promise<LiveRun> {
  const began = Date.now();
  await prepare(machine, input);
  const apps: AppRun[] = [];
  for (const app of input.apps) {
    const left = () => limits.total - seconds(began);
    apps.push(await runApp(machine, app, input.test, limits, left));
  }
  return { commitSha: input.commitSha, apps, seconds: seconds(began) };
}

async function must(machine: Machine, command: string, limit: number, problem: string): Promise<string> {
  const { code, output } = await machine.run(command, limit);
  if (code !== 0) throw new Error(`${problem} (exit ${code}) ${readable(output).slice(-500)}`);
  return output;
}

const image = (app: AppToRun) => `${app.ecosystem}:${app.version}`;

async function prepare(machine: Machine, { archive, apps, test }: { archive: string; apps: AppToRun[]; test: boolean }): Promise<void> {
  await must(machine, "mkdir -p /job/bankai /job/record && for i in $(seq 30); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1", 60, "The machine has no working Docker.");
  await machine.upload("/job/repo.tar.gz", archive);
  for (const [name, text] of Object.entries({ "proxy.js": PROXY, "escape.js": ESCAPE, "probe.js": PROBE, "visit.js": VISIT, "login.js": LOGIN, "failures.js": FAILURES, "spec.py": SPEC, "browse.js": BROWSE, "trace.js": TRACE, firewall: FIREWALL })) await machine.write(`/job/bankai/${name}`, text);
  // The app sees only the recorder, not Bankai's other scripts.
  await machine.write("/job/record/record.js", RECORD_NODE);
  await machine.write("/job/record/sitecustomize.py", RECORD_PYTHON);
  await must(machine, "chmod -R a+rX /job/bankai /job/record && nft -f /job/bankai/firewall && nft list table inet bankai", 20, "The machine's firewall could not be set.");
  await must(machine, "docker network create --label bankai bankai-out", 30, "The machine's network could not be set.");
  const images = new Set([HELPER, ...(test && apps.some(canRun) ? [ZAP_IMAGE, SCHEMATHESIS_IMAGE, BROWSER_IMAGE] : []), ...apps.filter(canRun).flatMap((app) => [image(app), ...app.services.flatMap((name) => service(name)?.image ?? [])])]);
  // A missing image fails its own app later.
  const pull = (name: string) => `{ timeout 240 docker pull -q ${quote(name)} || timeout 240 docker pull -q ${quote(name)}; } >/dev/null 2>&1 &`;
  await machine.run(`${[...images].map(pull).join(" ")} wait`, 540);
  await must(machine, `docker image inspect ${HELPER} >/dev/null`, 20, "The machine could not download Bankai's own image.");
}

const canRun = (app: AppToRun) => app.version !== null && /^\d{1,2}(\.\d{1,2})?$/.test(app.version);

async function runApp(machine: Machine, app: AppToRun, wantsTest: boolean, limits: Limits, left: () => number): Promise<AppRun> {
  const began = Date.now();
  const filled = fillIn(app);
  const report = { root: app.root, ecosystem: app.ecosystem, version: app.version, filledIn: Object.keys(filled).sort() };
  try {
    const { httpStatus, log } = await installAndStart(machine, app, filled, limits, left);
    const tested = wantsTest ? await testApp(machine, app, limits, left) : { test: null, api: null, described: null, browser: null, trace: null };
    return { ...report, outcome: "ran", step: null, reason: null, httpStatus, log, ...tested, seconds: seconds(began) };
  } catch (error) {
    if (!(error instanceof CouldNotTest)) throw error;
    return { ...report, outcome: "could_not_test", step: error.step, reason: error.message, httpStatus: null, log: error.log, test: null, api: null, described: null, browser: null, trace: null, seconds: seconds(began) };
  } finally {
    await stop(machine);
  }
}

/** Removes every container and network of the app, and its files. The next app must not find anything of this one. */
async function stop(machine: Machine): Promise<void> {
  await must(machine, `ids=$(docker ps -aq --filter label=bankai); [ -z "$ids" ] || docker rm -fv $ids >/dev/null
for name in bankai-app bankai-install; do ! docker network inspect $name >/dev/null 2>&1 || docker network rm $name >/dev/null || exit 1; done
rm -rf /job/app; [ -z "$(docker ps -aq --filter label=bankai)" ] && [ ! -e /job/app ]`, 90, "The app could not be stopped.");
}

/** Settings Bankai sets because the person left them empty. */
function fillIn(app: AppToRun): Record<string, string> {
  const given = new Set(app.settings.map((setting) => setting.name));
  const values: Record<string, string> = connectionSettings(app.reads, app.services);
  if (app.reads.includes("PORT")) values.PORT = String(app.port);
  if (app.reads.includes("HOST")) values.HOST = "0.0.0.0";
  return Object.fromEntries(Object.entries(values).filter(([name]) => !given.has(name)));
}

/** What an install, build or start needs around the approved command. */
function environment(app: AppToRun): { base: Record<string, string>; before: string | null } {
  const base: Record<string, string> = { HOME, PATH: `${HOME}/venv/bin:${HOME}/tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, NEXT_TELEMETRY_DISABLED: "1" };
  const commands = [app.install, app.build, app.start].join(" ; ");
  const uses = (tool: string) => new RegExp(`(^|[\\s;&|])${tool}(\\s|$)`).test(commands);
  if (app.ecosystem === "python") {
    Object.assign(base, { VIRTUAL_ENV: `${HOME}/venv`, PYTHONUNBUFFERED: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1", UV_PYTHON_DOWNLOADS: "never" });
    const tool = ["uv", "poetry", "pipenv"].find(uses);
    return { base, before: `python -m venv ${HOME}/venv${tool ? ` && pip install -q ${tool}` : ""}` };
  }
  Object.assign(base, {
    npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", COREPACK_NPM_REGISTRY: "https://registry.npmjs.org",
    npm_config_manage_package_manager_versions: "false", npm_config_package_manager_strict: "false",
    // Downloads from servers that are not reachable, and that no app needs to start.
    PUPPETEER_SKIP_DOWNLOAD: "1", PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", CYPRESS_INSTALL_BINARY: "0",
  });
  const major = Number(app.version);
  const add = (tool: string) => `npm install -g --prefix ${HOME}/tools ${tool}`;
  const before = uses("pnpm") ? add(`pnpm@${major < 16 ? 7 : major < 18 ? 8 : 9}`)
    : uses("yarn") ? (app.install?.includes("--immutable") ? `${add("corepack")} && corepack enable --install-directory ${HOME}/tools/bin` : add("yarn@1"))
    : null;
  return { base, before };
}

async function installAndStart(machine: Machine, app: AppToRun, filled: Record<string, string>, limits: Limits, left: () => number): Promise<{ httpStatus: number; log: string }> {
  if (!canRun(app)) throw new CouldNotTest("prepare", "No language version was approved.");
  if (posix.isAbsolute(app.root) || posix.normalize(app.root).split("/").includes("..")) throw new CouldNotTest("prepare", "Its folder is outside the repository.");
  const unknown = app.services.find((name) => !service(name));
  if (unknown) throw new CouldNotTest("prepare", `Bankai cannot start ${unknown} yet.`);
  for (const name of [image(app), ...app.services.map((item) => service(item)!.image)]) {
    if ((await machine.run(`docker image inspect ${quote(name)} >/dev/null 2>&1`, 20)).code !== 0) throw new CouldNotTest("prepare", `Bankai could not download the image ${name}.`);
  }

  // Each app gets a copy of the whole repository, because a workspace needs its parent folders. Paths inside it are resolved in the container.
  await must(machine, `mkdir -p /job/app/repo /job/app/home/tools/bin && tar -xzf /job/repo.tar.gz --strip-components=1 --no-same-owner -C /job/app/repo && chown -Rh 1000:1000 /job/app/repo /job/app/home`, 120, "The code could not be unpacked.");
  const { base, before } = environment(app);
  const settings = { ...filled, ...Object.fromEntries(app.settings.map(({ name, value }) => [name, value])) };
  await environmentFile(machine, "install", { ...base, CI: "true", HTTP_PROXY: "http://bankai-proxy:3128", HTTPS_PROXY: "http://bankai-proxy:3128", http_proxy: "http://bankai-proxy:3128", https_proxy: "http://bankai-proxy:3128" });
  await environmentFile(machine, "build", { ...base, CI: "true", HTTP_PROXY: "http://bankai-proxy:3128", HTTPS_PROXY: "http://bankai-proxy:3128", ...settings });
  const running = { ...base, PORT: String(app.port), NODE_ENV: "production", UV_OFFLINE: "1", UV_NO_SYNC: "1", ...settings } as Record<string, string>;
  await environmentFile(machine, "start", running);
  if (app.trace) await environmentFile(machine, "trace", { ...running, ...recorder(app, running) });

  const container = (name: string) => containerOf(app, name, name.replace("bankai-", ""));

  // Install and build: a network whose only exit is the filter.
  await network(machine, "bankai-install", "bk-install");
  await must(machine, `docker run -d --name bankai-proxy ${HELPERS} --network bankai-out ${HELPER} node /bankai/proxy.js && docker network connect bankai-install bankai-proxy`, 60, "The install's filter could not be started.");
  const step = async (name: "install" | "build", command: string, memory: string) => {
    const limit = Math.min(limits[name], left());
    if (limit <= 0) throw new CouldNotTest(name, OUT_OF_TIME);
    const started = Date.now();
    const { code, output } = await machine.run(`{ timeout -s KILL ${limit} docker run ${container(`bankai-${name}`)} --log-driver none --memory ${memory} --network bankai-install ${quote(image(app))} sh -c ${quote(command)}; echo $? >/job/code; } 2>&1 | tail -c ${LOG_BYTES}
docker rm -f bankai-${name} >/dev/null 2>&1; exit "$(cat /job/code)"`, limit + 60);
    if (code === 0) return;
    if (seconds(started) >= limit) throw new CouldNotTest(name, `The ${name} took longer than ${Math.ceil(limit / 60)} minutes.`, readable(output));
    const denied = await machine.run("docker logs bankai-proxy 2>&1 | grep '^DENY ' | sort -u | head -5", 20);
    const hosts = [...denied.output.matchAll(/^DENY ([A-Za-z0-9.-]{1,100})/gm)].map((match) => match[1]);
    throw new CouldNotTest(name, `The ${name} failed (exit ${code})${code === 137 ? ". It probably used too much memory" : ""}.${hosts.length ? ` It asked for ${hosts.join(", ")}, and only package registries can be reached.` : ""}`, readable(output));
  };
  if (before || app.install) await step("install", [before, app.install && `sh -c ${quote(app.install)}`].filter(Boolean).join(" && "), "4g");
  if (app.build) await step("build", app.build, "4g");

  // From here on nothing can leave: a network without any exit.
  await must(machine, "docker rm -f bankai-proxy >/dev/null", 30, "The install's filter could not be stopped.");
  await network(machine, "bankai-app", "bk-app");
  await startServices(machine, app, limits, left);
  await startApp(machine, app, container("bankai-start"));
  return await waitForAnswer(machine, app, Math.min(limits.start, left()));
}

const containerOf = (app: AppToRun, name: string, env: string) => `--name ${name} ${LOCKED} --env-file /job/app/${env}.env -v /job/app/repo:/repo -v /job/app/home:${HOME} -w ${quote(posix.join("/repo", app.root))}`;
const startApp = (machine: Machine, app: AppToRun, container: string) =>
  must(machine, `docker run -d ${container} --log-opt max-size=5m --log-opt max-file=1 --memory 2g --memory-swap 2g --network bankai-app --network-alias app ${quote(image(app))} sh -c ${quote(app.start)}`, 60, "The app's container could not be created.");

const OUT_OF_TIME = "The time for this live test was used up.";

/** Loads the recorder beside what the app sets itself. */
const recorder = (app: AppToRun, set: Record<string, string>): Record<string, string> => (app.ecosystem === "node"
  ? { NODE_OPTIONS: ["--require /record/record.js", set.NODE_OPTIONS].filter(Boolean).join(" ") }
  : { PYTHONPATH: ["/record", set.PYTHONPATH].filter(Boolean).join(":") });

/** One line per value. Docker reads the file as it is, without quotes. */
async function environmentFile(machine: Machine, name: string, values: Record<string, string>): Promise<void> {
  const lines = Object.entries(values).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) || /[\r\n\0]/.test(value)) throw new CouldNotTest("prepare", "One of its settings has a name or value that cannot be used.");
    return `${key}=${value}\n`;
  });
  await machine.write(`/job/app/${name}.env`, lines.join(""));
}

/** Creates a network without a way out, and proves it before any code of the app runs on it. */
async function network(machine: Machine, name: string, bridge: string): Promise<void> {
  await must(machine, `docker network create --internal --label bankai -o com.docker.network.bridge.name=${bridge} ${name}`, 30, "The app's network could not be created.");
  const output = await must(machine, `docker run --rm ${HELPERS} --dns 127.0.0.1 --network ${name} ${HELPER} node /bankai/escape.js`, 45, "The app's network could not be checked.");
  const result = json(output) as { networks?: unknown; reached?: unknown } | null;
  // Without an address of its own, the check would find nothing and prove nothing.
  if (result?.networks !== 1 || !Array.isArray(result.reached)) throw new Error("The app's network could not be checked.");
  if (result.reached.length) throw new Error(`The app's network is not closed: ${result.reached.join(", ")} could be reached. Nothing was run.`);
}

async function startServices(machine: Machine, app: AppToRun, limits: Limits, left: () => number): Promise<void> {
  const items = app.services.map((name) => ({ name, ...service(name)! }));
  for (const item of items) {
    const env = Object.entries(item.env).map(([key, value]) => `-e ${key}=${quote(value)}`).join(" ");
    await must(machine, `docker run -d --name bankai-${item.host} ${SERVICE} --log-opt max-size=5m --network bankai-app --network-alias ${item.host} ${env} ${item.image} ${item.command}`, 60, `${item.name} could not be created.`);
  }
  for (const item of items) {
    const limit = Math.min(limits.services, left());
    if (limit <= 0) throw new CouldNotTest("services", OUT_OF_TIME);
    if (!(await probe(machine, "bankai-app", "tcp", item.host, item.port, limit)).answered) throw new CouldNotTest("services", `${item.name} did not start in time.`);
  }
}

async function probe(machine: Machine, on: string, kind: "http" | "tcp", host: string, port: number, limit: number): Promise<{ answered: boolean; status: number | null }> {
  const { output } = await machine.run(`docker run --rm ${HELPERS} --network ${on} ${HELPER} node /bankai/probe.js ${kind} ${host} ${port} ${limit}`, limit + 45);
  const result = json(output) as { answered?: unknown; status?: unknown } | null;
  return { answered: result?.answered === true, status: typeof result?.status === "number" ? result.status : null };
}

async function waitForAnswer(machine: Machine, app: AppToRun, limit: number): Promise<{ httpStatus: number; log: string }> {
  if (limit <= 0) throw new CouldNotTest("start", OUT_OF_TIME);
  const began = Date.now();
  const log = async () => readable((await machine.run(`docker logs bankai-start 2>&1 | tail -c ${LOG_BYTES}`, 30)).output);
  const stillRuns = async () => {
    const [running, code, memory] = (await must(machine, "docker inspect -f '{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}' bankai-start", 20, "The app's container is gone.")).trim().split(" ");
    if (running !== "true") throw new CouldNotTest("start", memory === "true" ? "The app used too much memory and was stopped." : `The app stopped by itself (exit ${code}).`, await log());
  };
  while (seconds(began) < limit) {
    const { answered, status } = await probe(machine, "bankai-app", "http", "app", app.port, Math.min(8, limit));
    await stillRuns();
    if (!answered || status === null) continue;
    // Some apps answer once and then fall over.
    await machine.run("sleep 3", 15);
    await stillRuns();
    return { httpStatus: status, log: await log() };
  }
  const local = (await probe(machine, "container:bankai-start", "tcp", "127.0.0.1", app.port, 2)).answered;
  throw new CouldNotTest("start", local
    ? `The app listens on port ${app.port} only for itself. It has to listen on 0.0.0.0.`
    : `The app did not answer on port ${app.port} within ${limit} seconds.`, await log());
}

const MAX_REPORT_BYTES = 32 * 1024 * 1024;
/** Schemathesis records every answer, and an app can answer with a lot. */
const MAX_RECORD_BYTES = 2_000_000_000;

type Session = Record<string, string>;

/** Signs in with the approved test account. The session stays in this run and is not part of any result. */
async function signIn(machine: Machine, app: AppToRun, setup: LoginSetup): Promise<{ session: Session } | { problem: string }> {
  await machine.write("/job/app/zap/login.json", JSON.stringify(setup));
  await must(machine, "chown 1000:1000 /job/app/zap/login.json", 20, "The login could not be prepared.");
  const { output } = await machine.run(`docker run --rm ${HELPERS} -v /job/app/zap:/zap:ro --network bankai-app ${HELPER} node /bankai/login.js /zap/login.json app ${app.port}`, 70);
  const result = json(output) as { ok?: unknown; why?: unknown; signup?: unknown; login?: unknown; headers?: unknown } | null;
  // It comes from the app and goes into ZAP's plan.
  const headers = result?.ok === true && result.headers && typeof result.headers === "object" ? Object.entries(result.headers).filter(([name, value]) => /^(Authorization|Cookie)$/.test(name) && typeof value === "string" && /^[\x20-\x7e]{1,8000}$/.test(value)) : [];
  if (headers.length) return { session: Object.fromEntries(headers) as Session };
  const signup = typeof result?.signup === "number" && (result.signup < 200 || result.signup >= 400) ? ` The sign-up answered ${result.signup || "nothing"}.` : "";
  return { problem: `${result?.why === "refused" ? `The login answered ${Number(result.login) || "nothing"}.`
    : result?.why === "no session" ? "The login gave neither a cookie nor a token."
    : result?.why === "unproven" ? "A wrong password got the same answer, so Bankai cannot tell whether the login worked."
    : "The login did not answer in time."}${signup}` };
}

/** The status of each request, null where no answer came. */
async function visit(machine: Machine, app: AppToRun, requests: TestRequest[], session: Session): Promise<Array<number | null>> {
  await machine.write("/job/app/zap/requests.json", JSON.stringify(requests.map((request) => ({ ...request, headers: { ...request.headers, ...session } }))));
  await must(machine, "chown 1000:1000 /job/app/zap/requests.json", 20, "ZAP's folder could not be made.");
  const { output } = await machine.run(`docker run --rm ${HELPERS} -v /job/app/zap:/zap:ro --network bankai-app ${HELPER} node /bankai/visit.js /zap/requests.json app ${app.port} 60`, 100);
  const statuses = json(output);
  return requests.map((_request, index) => (Array.isArray(statuses) && typeof statuses[index] === "number" ? statuses[index] : null));
}

/** An app may repeat the session in its answers, and reports quote those. */
function withoutSession(problems: Problem[], session: Session): Problem[] {
  const secrets = Object.values(session).flatMap((value) => value.split("; ").map((part) => part.replace(/^(Bearer |[^=]*=)/, ""))).filter((value) => value.length > 5);
  const clean = (value: string | null) => value && secrets.reduce((text, secret) => text.replaceAll(secret, "[session]"), value);
  return problems.map((problem) => ({ ...problem, attack: clean(problem.attack), evidence: clean(problem.evidence) }));
}

const refused = (code: number | null) => code === 401 || code === 403;

function reached(app: AppToRun, requests: TestRequest[], statuses: Array<number | null>) {
  // 404 and 405 mean that the route is not at this address.
  const seen = app.routes.map((_route, route) => requests.flatMap((request, index) => { const code = statuses[index]; return request.route === route && code != null && code !== 404 && code !== 405 ? [code] : []; }));
  const which = (test: (codes: number[]) => boolean) => seen.flatMap((codes, route) => (codes.length > 0 && test(codes) ? [route] : []));
  return { answered: which((codes) => codes.some((code) => code < 500)), behindLogin: which((codes) => codes.every(refused)), failing: which((codes) => codes.every((code) => code >= 500)) };
}

/** The candidates that the running app has. At least one request must get another answer there than at an address that no app has. */
async function confirm(machine: Machine, app: AppToRun, candidates: Route[][], session: Session): Promise<Map<Route[], Route>> {
  const flat = candidates.flat();
  const requests = requestsFor(flat).filter((request) => request.route !== null && !LOGOUT.test(request.path));
  if (!requests.length) return new Map();
  const beside = new Map<string, TestRequest>();
  const keyOf = (request: TestRequest) => { const { method, path } = flat[request.route!]!; return JSON.stringify([method, besideAddress(path), request.headers, request.body]); };
  for (const request of requests) beside.set(keyOf(request), { ...request, path: besideAddress(flat[request.route!]!.path), route: null });
  const controls = [...beside.keys()];
  // The addresses that do not exist come first, so that nothing there depends on what the others changed.
  const statuses = await visit(machine, app, [...beside.values(), ...requests], session);
  const there = new Set(requests.flatMap((request, index) => {
    const [status, other] = [statuses[controls.length + index], statuses[controls.indexOf(keyOf(request))]];
    return status != null && other != null && status !== 404 && status !== 405 && status !== other ? [request.route!] : [];
  }));
  const found = new Map<Route[], Route>();
  for (const candidate of candidates) {
    const route = candidate.find((item) => there.has(flat.indexOf(item)));
    if (route) found.set(candidate, route);
  }
  return found;
}

/** Adds the routes of the app's own OpenAPI description that the running app really has. */
async function withDescribed(machine: Machine, app: AppToRun): Promise<{ app: AppToRun; described: Described | null }> {
  const { output } = await machine.run(`timeout -s KILL 60 docker run --rm ${HELPERS} --memory 1g --network bankai-app -v /job/app/repo:/repo:ro --entrypoint python ${SCHEMATHESIS_IMAGE} /bankai/spec.py ${quote(posix.join("/repo", app.root))} app ${app.port} 2>/dev/null`, 90);
  const found = readDescriptions(json(output), app.routes);
  if (!found || (!found.from.length && !found.unreadable.length)) return { app, described: null };
  const confirmed = await confirm(machine, app, found.candidates, {});
  // An app that asks for a login everywhere shows its addresses only after one.
  const hidden = found.candidates.filter((candidate) => !confirmed.has(candidate));
  if (app.login && hidden.length) {
    const early = await signIn(machine, app, app.login);
    if ("session" in early) for (const [candidate, route] of await confirm(machine, app, hidden, early.session)) confirmed.set(candidate, route);
  }
  // Two descriptions can lead to the same address.
  const added = [...new Map([...confirmed.values()].map((route) => [`${route.method} ${openPath(route.path).path}`, route])).values()];
  const { from, unreadable, cut } = found;
  return { app: { ...app, routes: [...found.routes, ...added] }, described: { from, unreadable, added: added.length, unconfirmed: found.candidates.length - confirmed.size, cut } };
}

/** Opens the pages in a real browser. Requests that only their code sends become routes for the other tests. */
async function browse(machine: Machine, app: AppToRun, limit: number): Promise<{ app: AppToRun; browser: BrowserRun }> {
  const result = (status: BrowserRun["status"], reason: string | null, extra: Partial<BrowserRun> = {}): BrowserRun => ({ tool: "playwright", version: BROWSER_VERSION, status, reason, pages: 0, added: 0, problems: [], ...extra });
  if (limit < 45) return { app, browser: result("failed", OUT_OF_TIME) };
  if ((await machine.run(`docker image inspect ${quote(BROWSER_IMAGE)} >/dev/null 2>&1`, 20)).code !== 0) return { app, browser: result("failed", "Bankai could not download the browser.") };
  const first = app.login ? await signIn(machine, app, app.login) : null;
  const session = first && "session" in first ? first.session : {};
  const paths = requestsFor(app.routes).filter((request) => request.method === "GET" && !LOGOUT.test(request.path)).map((request) => request.path);
  // The container's name, because browsers open the name "app" only over HTTPS: the ending .app is on their list for that.
  await machine.write("/job/app/browser/setup.json", JSON.stringify({ origin: `http://bankai-start:${app.port}`, paths, session, seconds: limit - 30 }));
  await must(machine, "chown -R 1000:1000 /job/app/browser", 20, "The browser's folder could not be made.");
  await machine.run(`timeout -s KILL ${limit} docker run --rm --name bankai-browser ${BROWSER} --network bankai-app -v /job/bankai:/bankai:ro -v /job/app/browser:/work --entrypoint node ${BROWSER_IMAGE} /bankai/browse.js /work/setup.json >/job/app/browser.log 2>&1; docker rm -f bankai-browser >/dev/null 2>&1`, limit + 60);
  let seen: BrowserResult;
  try {
    if ((await machine.run("test -s /job/app/browser/result.json", 20)).code !== 0) return { app, browser: result("failed", "The browser ended without a report.") };
    seen = readBrowser(await machine.read("/job/app/browser/result.json", MAX_REPORT_BYTES));
  } catch (error) { return { app, browser: result("failed", error instanceof Error ? error.message : "The browser's report could not be read.") }; }
  const { routes, candidates, cut } = addTo(app.routes, seen.requests.map(({ method, path, query, body }) => ({ method, paths: [path], query, body })), answers);
  const confirmed = [...(await confirm(machine, app, candidates, session)).values()];
  const reason = [
    !await isAlive(machine) ? STOPPED : !seen.finished && "The browser ran out of time before it had opened and tried everything.",
    (seen.cut || cut) && "The app has more pages, requests or inputs than Bankai tries.",
    seen.silent > 0 && `${seen.silent} ${seen.silent === 1 ? "address" : "addresses"} did not open.`,
    seen.scripts.length > 0 && `Pages load code from ${seen.scripts.slice(0, 5).join(", ")}, which the sandbox does not allow, so they may not have worked.`,
    first && "problem" in first && "Bankai could not log in, so pages behind the login were not opened.",
  ].filter(Boolean).join(" ") || null;
  return {
    app: { ...app, routes: [...routes, ...confirmed] },
    browser: result(reason ? "partial" : "complete", reason, { pages: seen.pages, added: confirmed.length, problems: withoutSession(browserProblems(seen.found, app.root, app.routes), session) }),
  };
}

/** `crashed`: those of the opened routes that answer with a server error, not with a refusal, when nobody is logged in. */
interface Explored { requests: TestRequest[]; session: Session; opened: number[]; crashed: number[]; loginProblem: string | null; seen: ReturnType<typeof reached>; login: TestRun["login"]; routes: TestRun["routes"] }

/** Visits every known route, first without and then with a login, to know what a test can reach at all. */
async function explore(machine: Machine, app: AppToRun): Promise<Explored> {
  const everything = requestsFor(app.routes);
  const before = reached(app, everything, await visit(machine, app, everything, {}));
  let requests = everything, session: Session = {}, seen = before, loginProblem: string | null = null, opened: number[] = [], crashed: number[] = [];
  if (app.login) {
    const first = await signIn(machine, app, app.login);
    if ("problem" in first) loginProblem = first.problem;
    else {
      requests = everything.filter((request) => !LOGOUT.test(request.path));
      seen = reached(app, requests, await visit(machine, app, requests, first.session));
      const works = (route: number) => seen.answered.includes(route) && !seen.behindLogin.includes(route);
      // Some routes fall over without a login instead of refusing. A second look without one shows that it was not chance.
      const suspects = before.failing.filter(works);
      if (suspects.length) {
        const again = requests.filter((request) => request.route !== null && suspects.includes(request.route));
        const { failing } = reached(app, again, await visit(machine, app, again, {}));
        crashed = suspects.filter((route) => failing.includes(route));
      }
      opened = [...before.behindLogin.filter(works), ...crashed];
      session = await renew(machine, app, first.session);
    }
  }
  return {
    requests, session, opened, crashed, loginProblem, seen, login: app.login ? { ok: loginProblem === null, opened: opened.length } : null,
    routes: { known: app.routes.length, answered: seen.answered.length, behindLogin: seen.behindLogin.length, failing: seen.failing.length },
  };
}

/** What ran before may have ended the session, so the next part gets a new one. */
async function renew(machine: Machine, app: AppToRun, session: Session): Promise<Session> {
  if (!app.login || !Object.keys(session).length) return session;
  const next = await signIn(machine, app, { ...app.login, signup: null });
  return "session" in next ? next.session : session;
}

const isAlive = async (machine: Machine) => (await machine.run("docker inspect -f '{{.State.Running}}' bankai-start", 20)).output.trim() === "true";

/** Whether the routes the login had opened answer again as they do without one. */
async function signedOut(machine: Machine, app: AppToRun, { requests, opened, crashed }: Explored, session: Session): Promise<boolean> {
  const again = requests.filter((request) => request.method === "GET" && request.route !== null && opened.includes(request.route));
  const statuses = again.length ? await visit(machine, app, again, session) : [];
  return again.length > 0 && again.every((request, index) => refused(statuses[index]!) || (crashed.includes(request.route!) && (statuses[index] ?? 0) >= 500));
}

/** An address that no route has. */
const NOWHERE = "/bankai/no-such-address/1";
/** More different bodies than this are not looked at again. Their errors stay with their routes. */
const MAX_REPLAYS = 300;

/** The failures that are not the route's own: the same body gets a server error at an address without a route, where an
 *  ordinary body does not. Then the cause is code that every request passes. */
async function causedAnywhere(machine: Machine, app: AppToRun, failures: Failure[], session: Session): Promise<Set<Failure>> {
  const kinds = [["application/json", "{}"], ["application/x-www-form-urlencoded", "a=1"]] as const;
  const requests: TestRequest[] = [], index = new Map<string, number>();
  const send = (method: string, type: string, body: string): number => {
    const key = JSON.stringify([method, type, body]);
    if (!index.has(key)) index.set(key, requests.push({ method, path: NOWHERE, headers: { "Content-Type": type }, body, route: null }) - 1);
    return index.get(key)!;
  };
  const pairs = failures.flatMap((failure) => {
    const kind = kinds.find(([type]) => failure.contentType?.startsWith(type));
    if (!kind || !failure.body || requests.length >= MAX_REPLAYS) return [];
    return [{ failure, ordinary: send(failure.method, kind[0], kind[1]), same: send(failure.method, kind[0], failure.body) }];
  });
  if (!pairs.length) return new Set();
  const statuses = await visit(machine, app, requests, session);
  return new Set(pairs.filter(({ ordinary, same }) => (statuses[ordinary] ?? 500) < 500 && (statuses[same] ?? 0) >= 500).map(({ failure }) => failure));
}

const STOPPED = "The app stopped during the test.";
const LOGIN_ENDED = "The login ended during the test, so what is behind it was tested only in part.";

/** Attacks the running app with ZAP, and then sends its routes unexpected values with Schemathesis. */
async function testApp(machine: Machine, approved: AppToRun, limits: Limits, left: () => number): Promise<Pick<AppRun, "described" | "browser" | "trace"> & { test: TestRun; api: ApiRun }> {
  await must(machine, "mkdir -p /job/app/zap /job/app/api /job/app/browser && chown -R 1000:1000 /job/app/zap /job/app/api /job/app/browser", 20, "The tests' folders could not be made.");
  if (Math.min(limits.test, left()) < 180) {
    const none = { version: "", status: "failed" as const, reason: OUT_OF_TIME, problems: [] };
    return {
      described: null, trace: null, browser: { ...none, tool: "playwright", version: BROWSER_VERSION, pages: 0, added: 0 },
      test: { ...none, tool: "zap", version: ZAP_VERSION, routes: { known: approved.routes.length, answered: 0, behindLogin: 0, failing: 0 }, login: null },
      api: { ...none, tool: "schemathesis", version: SCHEMATHESIS_VERSION, routes: { known: approved.routes.length, tested: 0 } },
    };
  }
  const { app: described, described: description } = await withDescribed(machine, approved);
  // The other tests come first when there is not enough time for all.
  const { app, browser } = await browse(machine, described, Math.min(limits.browser, left() - limits.test - limits.api));
  const began = Date.now(), limit = Math.min(limits.test, left());
  const explored = await explore(machine, app);
  const test = await attack(machine, app, explored, limit - seconds(began));
  const api = await sendUnexpected(machine, app, explored, Math.min(limits.api, left()));
  // Last, because the app has to be started again with the recorder.
  return { test, api, described: description, browser, trace: app.trace ? await traceRoutes(machine, app, limits, left).catch((error: unknown): TraceRun => ({ status: "failed", reason: error instanceof Error ? error.message : "The recorder failed.", routes: [] })) : null };
}

/** A test that does not finish says so, and keeps what it found until then. */
async function attack(machine: Machine, app: AppToRun, explored: Explored, limit: number): Promise<TestRun> {
  const { requests, session, loginProblem, login, routes } = explored;
  const result = (status: TestRun["status"], reason: string | null, problems: Problem[] = []): TestRun => ({ tool: "zap", version: ZAP_VERSION, status, reason, routes, login, problems });
  if ((await machine.run(`docker image inspect ${quote(ZAP_IMAGE)} >/dev/null 2>&1`, 20)).code !== 0) return result("failed", "Bankai could not download ZAP.");
  // ZAP needs a while to start and to write its report.
  const scanMinutes = Math.floor((limit - 120) / 60);
  if (scanMinutes < 1) return result("failed", OUT_OF_TIME);
  const toEnd = scanMinutes * 60 + 120;
  await machine.write("/job/app/zap/plan.yaml", zapPlan(`http://app:${app.port}`, requests, app.services, scanMinutes, session));
  await must(machine, "chown -R 1000:1000 /job/app/zap", 20, "ZAP's folder could not be made.");
  await machine.run(`timeout -s KILL ${toEnd} docker run --name bankai-zap ${SCANNER} --network bankai-app -v /job/app/zap:/zap/wrk ${ZAP_IMAGE} zap.sh -Xmx1400m -silent -cmd -autorun /zap/wrk/plan.yaml >/job/app/zap.log 2>&1; docker rm -f bankai-zap >/dev/null 2>&1`, toEnd + 60);
  const log = (await machine.run("grep -a '^Job ' /job/app/zap.log | tail -c 4000", 20)).output;
  if ((await machine.run("test -s /job/app/zap/report.json", 20)).code !== 0) return result("failed", "ZAP ended without a report.");
  let report: ReturnType<typeof readReport>;
  try { report = readReport(await machine.read("/job/app/zap/report.json", MAX_REPORT_BYTES), app.root, app.routes); } catch (error) {
    return result("failed", error instanceof Error ? error.message : "ZAP's report could not be read.");
  }
  const alive = await isAlive(machine);
  const names = app.notAllowed.join(" and ");
  const reasons = [
    !alive ? STOPPED
      : !scanEnded(log, scanMinutes) ? "ZAP ran out of time before it had tried everything."
      : report.cut ? "ZAP reported more problems than Bankai keeps." : null,
    loginProblem && `Bankai could not log in, so what is behind the login was not tested. ${loginProblem}`,
    alive && await signedOut(machine, app, explored, session) && LOGIN_ENDED,
    names && `The code uses ${names}, but the approval does not allow ${app.notAllowed.length > 1 ? "them" : "it"}. What needs ${app.notAllowed.length > 1 ? "them" : "it"} was not really tested.`,
    routes.known > 0 && routes.answered === 0 && "None of the known routes answered properly.",
  ].filter(Boolean);
  const reason = reasons.join(" ") || null;
  return result(reason ? "partial" : "complete", reason, withoutSession(report.problems, session));
}

/** Routes that fail with ordinary values are left out: a server error there would say nothing about unexpected ones. */
async function sendUnexpected(machine: Machine, app: AppToRun, explored: Explored, limit: number): Promise<ApiRun> {
  const { seen } = explored;
  const skipped = (index: number) => seen.failing.includes(index) || seen.behindLogin.includes(index) || LOGOUT.test(app.routes[index]!.path);
  const routes = app.routes.filter((_route, index) => !skipped(index));
  const tested = seen.answered.filter((index) => !skipped(index)).length;
  const result = (status: ApiRun["status"], reason: string | null, problems: Problem[] = []): ApiRun => ({ tool: "schemathesis", version: SCHEMATHESIS_VERSION, status, reason, routes: { known: app.routes.length, tested: status === "failed" ? 0 : tested }, problems });
  if (!app.routes.length) return result("failed", "No routes were known from the code, so Bankai could not send them unexpected values.");
  if (!tested) return result("failed", "No known route worked with ordinary values, so Bankai could not send unexpected ones.");
  if (limit < 60) return result("failed", OUT_OF_TIME);
  if ((await machine.run(`docker image inspect ${quote(SCHEMATHESIS_IMAGE)} >/dev/null 2>&1`, 20)).code !== 0) return result("failed", "Bankai could not download Schemathesis.");
  if (!await isAlive(machine)) return result("failed", "The app had already stopped before Schemathesis could test it.");

  const session = await renew(machine, app, explored.session);
  await machine.write("/job/app/api/openapi.json", openApi(routes));
  await machine.write("/job/app/api/schemathesis.toml", SCHEMATHESIS_CONFIG);
  await machine.write("/job/app/api/long_headers.py", LONG_HEADERS);
  await must(machine, "chown -R 1000:1000 /job/app/api", 20, "Schemathesis's folder could not be made.");
  const headers = Object.entries(session).map(([name, value]) => `-H ${quote(`${name}: ${value}`)}`).join(" ");
  // The interrupt goes to the container itself, because it got lost on its way through `docker run`. It lets the tool write
  // its report. The timeout ends it if it does not.
  await machine.run(`(sleep ${limit - 30}; docker kill -s INT bankai-api) >/dev/null 2>&1 & waiting=$!
timeout -s KILL ${limit} docker run --name bankai-api ${API_TESTER} --ulimit fsize=${MAX_RECORD_BYTES} --network bankai-app -v /job/app/api:/work ${SCHEMATHESIS_IMAGE} --config-file /work/schemathesis.toml run /work/openapi.json -u http://app:${app.port} -c not_a_server_error --phases coverage,fuzzing -n 30 --generation-deterministic --continue-on-failure --request-timeout ${ANSWER_LIMIT} --max-redirects 0 --no-color --warnings off ${headers} --report ndjson,json --report-ndjson-path /work/record.ndjson --report-json-path /work/summary.json >/job/app/api.log 2>&1
kill $waiting 2>/dev/null; docker rm -f bankai-api >/dev/null 2>&1`, limit + 60);
  if ((await machine.run("test -s /job/app/api/record.ndjson && test -s /job/app/api/summary.json", 20)).code !== 0) return result("failed", "Schemathesis ended without a report.");
  if ((await machine.run(`docker run --rm ${HELPERS} --memory 1g --network none -v /job/app/api:/api:ro ${HELPER} node --max-old-space-size=800 /bankai/failures.js /api/record.ndjson >/job/app/failures.json`, 90)).code !== 0) return result("failed", "Schemathesis's report could not be read.");
  let report: ReturnType<typeof readSchemathesis>;
  try { report = readSchemathesis(await machine.read("/job/app/api/summary.json", MAX_REPORT_BYTES), await machine.read("/job/app/failures.json", MAX_REPORT_BYTES), routes); } catch (error) {
    return result("failed", error instanceof Error ? error.message : "Schemathesis's report could not be read.");
  }
  const alive = await isAlive(machine);
  const { problems, cut } = problemsOf(report.failures, alive ? await causedAnywhere(machine, app, report.failures, session) : new Set(), app.root, routes);
  const reason = [!alive ? STOPPED : report.unfinished ?? (cut ? "Schemathesis reported more problems than Bankai keeps." : null), alive && await signedOut(machine, app, explored, session) && LOGIN_ENDED].filter(Boolean).join(" ") || null;
  return result(reason ? "partial" : "complete", reason, withoutSession(problems, session));
}

/** Starts the app once more with a recorder inside it, and calls each route on its own. Whatever goes wrong costs only this. */
async function traceRoutes(machine: Machine, app: AppToRun, limits: Limits, left: () => number): Promise<TraceRun> {
  const failed = (reason: string): TraceRun => ({ status: "failed", reason, routes: [] });
  if (!app.routes.length) return failed("No routes are known.");
  if (left() < limits.trace + 60) return failed(OUT_OF_TIME);
  await must(machine, "docker rm -f bankai-start >/dev/null; rm -rf /job/app/trace /job/app/traced; mkdir -p /job/app/trace/out /job/app/traced && chown -R 1000:1000 /job/app/trace /job/app/traced", 60, "The recorder's folders could not be made.");
  await startApp(machine, app, `${containerOf(app, "bankai-start", "trace")} -v /job/record:/record:ro -v /job/app/trace:/trace`);
  try { await waitForAnswer(machine, app, Math.min(60, left())); } catch (error) { return failed(`The app did not start again with the recorder. ${error instanceof Error ? error.message : ""}`.trim()); }
  // The app is new, and may have forgotten the account.
  const login = app.login ? await signIn(machine, app, app.login) : null;
  const session = login && "session" in login ? login.session : {};
  const nowhere = (["GET", "POST"] as const).map((method): TestRequest => ({ method, path: NOWHERE, headers: method === "POST" ? { "Content-Type": "application/json" } : {}, body: method === "POST" ? "{}" : "", route: null }));
  const requests = [...nowhere, ...requestsFor(app.routes).filter((request) => request.route !== null && !LOGOUT.test(request.path))];
  await machine.write("/job/app/traced/requests.json", JSON.stringify(requests.map((request) => ({ ...request, headers: { ...request.headers, ...session } }))));
  await must(machine, "chown -R 1000:1000 /job/app/traced", 20, "The recorder's folders could not be made.");
  await machine.run(`docker run --rm ${HELPERS} -v /job/app/trace:/trace -v /job/app/traced:/traced --network bankai-app ${HELPER} node /bankai/trace.js /traced/requests.json app ${app.port} ${limits.trace - 20} /trace /traced/result.json`, limits.trace + 20);
  if ((await machine.run("test -s /job/app/traced/result.json", 20)).code !== 0) return failed("The recorder ended without a report.");
  try {
    const trace = readTrace(await machine.read("/job/app/traced/result.json", MAX_REPORT_BYTES), app.routes);
    return login && "problem" in login && trace.status === "complete" ? { ...trace, status: "partial", reason: "Bankai could not log in, so routes behind the login show only how they refuse." } : trace;
  } catch (error) { return failed(error instanceof Error ? error.message : "The recorder's report could not be read."); }
}

function json(output: string): unknown {
  try { return JSON.parse(output.trim().split("\n").at(-1) ?? ""); } catch { return null; }
}
