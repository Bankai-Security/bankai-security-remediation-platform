// Installs, starts, tests and stops approved apps, one after the other, in Docker containers on a machine that is destroyed
// afterwards. Their code is hostile until shown otherwise. An app's own container has no way out of its network; during an
// install, only the package registries can be reached. Before any of its code runs, the runner tries both networks itself.
import { posix } from "node:path";
import { ESCAPE, LOGIN, PROBE, PROXY, VISIT } from "./guest-scripts.js";
import type { Machine } from "./machine.js";
import { LOGOUT, requestsFor, type TestRequest } from "./requests.js";
import { connectionSettings, service } from "./services.js";
import type { AppRun, AppToRun, LiveRun, LoginSetup, Problem, RunStep, TestRun } from "./types.js";
import { readReport, scanEnded, ZAP_IMAGE, ZAP_VERSION, zapPlan } from "./zap.js";

/** Seconds each part may take. */
export const LIMITS = { total: 20 * 60, install: 8 * 60, build: 5 * 60, services: 90, start: 120, test: 7 * 60 };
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
  await must(machine, "mkdir -p /job/bankai && for i in $(seq 30); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1", 60, "The machine has no working Docker.");
  await machine.upload("/job/repo.tar.gz", archive);
  for (const [name, text] of Object.entries({ "proxy.js": PROXY, "escape.js": ESCAPE, "probe.js": PROBE, "visit.js": VISIT, "login.js": LOGIN, firewall: FIREWALL })) await machine.write(`/job/bankai/${name}`, text);
  await must(machine, "chmod -R a+rX /job/bankai && nft -f /job/bankai/firewall && nft list table inet bankai", 20, "The machine's firewall could not be set.");
  await must(machine, "docker network create --label bankai bankai-out", 30, "The machine's network could not be set.");
  const images = new Set([HELPER, ...(test && apps.some(canRun) ? [ZAP_IMAGE] : []), ...apps.filter(canRun).flatMap((app) => [image(app), ...app.services.flatMap((name) => service(name)?.image ?? [])])]);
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
    const test = wantsTest ? await testApp(machine, app, Math.min(limits.test, left())) : null;
    return { ...report, outcome: "ran", step: null, reason: null, httpStatus, log, test, seconds: seconds(began) };
  } catch (error) {
    if (!(error instanceof CouldNotTest)) throw error;
    return { ...report, outcome: "could_not_test", step: error.step, reason: error.message, httpStatus: null, log: error.log, test: null, seconds: seconds(began) };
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
  await environmentFile(machine, "start", { ...base, PORT: String(app.port), NODE_ENV: "production", UV_OFFLINE: "1", UV_NO_SYNC: "1", ...settings });

  const container = (name: string) => `--name ${name} ${LOCKED} --env-file /job/app/${name.replace("bankai-", "")}.env -v /job/app/repo:/repo -v /job/app/home:${HOME} -w ${quote(posix.join("/repo", app.root))}`;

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
  await must(machine, `docker run -d ${container("bankai-start")} --log-opt max-size=5m --log-opt max-file=1 --memory 2g --memory-swap 2g --network bankai-app --network-alias app ${quote(image(app))} sh -c ${quote(app.start)}`, 60, "The app's container could not be created.");
  return await waitForAnswer(machine, app, Math.min(limits.start, left()));
}

const OUT_OF_TIME = "The time for this live test was used up.";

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

/** Lets ZAP attack the running app, signed in when a login was approved. A test that does not finish says so, and keeps what it found until then. */
async function testApp(machine: Machine, app: AppToRun, limit: number): Promise<TestRun> {
  const began = Date.now();
  const result = (status: TestRun["status"], reason: string | null, more: Partial<TestRun> = {}): TestRun => ({ tool: "zap", version: ZAP_VERSION, status, reason, routes: { known: app.routes.length, answered: 0, behindLogin: 0, failing: 0 }, login: null, problems: [], ...more });
  if (limit < 180) return result("failed", OUT_OF_TIME);
  if ((await machine.run(`docker image inspect ${quote(ZAP_IMAGE)} >/dev/null 2>&1`, 20)).code !== 0) return result("failed", "Bankai could not download ZAP.");
  await must(machine, "mkdir -p /job/app/zap && chown -R 1000:1000 /job/app/zap", 20, "ZAP's folder could not be made.");

  const everything = requestsFor(app.routes);
  const before = reached(app, everything, await visit(machine, app, everything, {}));
  let session: Session = {}, after = before, loginProblem: string | null = null, opened: number[] = [];
  let requests = everything;
  if (app.login) {
    const first = await signIn(machine, app, app.login);
    if ("problem" in first) loginProblem = first.problem;
    else {
      requests = everything.filter((request) => !LOGOUT.test(request.path));
      after = reached(app, requests, await visit(machine, app, requests, first.session));
      opened = before.behindLogin.filter((route) => after.answered.includes(route) && !after.behindLogin.includes(route));
      // Those visits may have ended the session, so ZAP gets a new one.
      const second = await signIn(machine, app, { ...app.login, signup: null });
      session = "session" in second ? second.session : first.session;
    }
  }
  const login = app.login ? { ok: loginProblem === null, opened: opened.length } : null;
  const routes = { known: app.routes.length, answered: after.answered.length, behindLogin: after.behindLogin.length, failing: after.failing.length };

  // ZAP needs a while to start and to write its report.
  const scanMinutes = Math.floor((limit - seconds(began) - 120) / 60);
  if (scanMinutes < 1) return result("failed", OUT_OF_TIME, { routes, login });
  const toEnd = scanMinutes * 60 + 120;
  await machine.write("/job/app/zap/plan.yaml", zapPlan(`http://app:${app.port}`, requests, app.services, scanMinutes, session));
  await must(machine, "chown -R 1000:1000 /job/app/zap", 20, "ZAP's folder could not be made.");
  await machine.run(`timeout -s KILL ${toEnd} docker run --name bankai-zap ${SCANNER} --network bankai-app -v /job/app/zap:/zap/wrk ${ZAP_IMAGE} zap.sh -Xmx1400m -silent -cmd -autorun /zap/wrk/plan.yaml >/job/app/zap.log 2>&1; docker rm -f bankai-zap >/dev/null 2>&1`, toEnd + 60);
  const log = (await machine.run("grep -a '^Job ' /job/app/zap.log | tail -c 4000", 20)).output;
  if ((await machine.run("test -s /job/app/zap/report.json", 20)).code !== 0) return result("failed", "ZAP ended without a report.", { routes, login });
  let report: ReturnType<typeof readReport>;
  try { report = readReport(await machine.read("/job/app/zap/report.json", MAX_REPORT_BYTES), app.root, app.routes); } catch (error) {
    return result("failed", error instanceof Error ? error.message : "ZAP's report could not be read.", { routes, login });
  }
  const alive = (await machine.run("docker inspect -f '{{.State.Running}}' bankai-start", 20)).output.trim() === "true";
  const again = alive ? requests.filter((request) => request.method === "GET" && request.route !== null && opened.includes(request.route)) : [];
  const signedOut = again.length > 0 && (await visit(machine, app, again, session)).every(refused);
  const names = app.notAllowed.join(" and ");
  const reasons = [
    !alive ? "The app stopped during the test."
      : !scanEnded(log, scanMinutes) ? "ZAP ran out of time before it had tried everything."
      : report.cut ? "ZAP reported more problems than Bankai keeps." : null,
    loginProblem && `Bankai could not log in, so what is behind the login was not tested. ${loginProblem}`,
    signedOut && "The login ended during the test, so what is behind it was tested only in part.",
    names && `The code uses ${names}, but the approval does not allow ${app.notAllowed.length > 1 ? "them" : "it"}. What needs ${app.notAllowed.length > 1 ? "them" : "it"} was not really tested.`,
    routes.known > 0 && routes.answered === 0 && "None of the known routes answered properly.",
  ].filter(Boolean);
  const reason = reasons.join(" ") || null;
  return result(reason ? "partial" : "complete", reason, { routes, login, problems: withoutSession(report.problems, session) });
}

function json(output: string): unknown {
  try { return JSON.parse(output.trim().split("\n").at(-1) ?? ""); } catch { return null; }
}
