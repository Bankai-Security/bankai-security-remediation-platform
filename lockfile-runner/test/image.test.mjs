// End-to-end tests against the built image and the real registries:
//   npm run test:image
// Each case builds a small repository, locks it with the real tool (the "base commit"), applies the
// kind of change a remediation model makes (often with a broken lockfile edit), sends it to the
// runner, writes the runner's answer back and checks it with the ecosystem's own frozen/locked check.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const IMAGE = process.env.RUNNER_IMAGE ?? "bankai-lockfile-runner:test";
const TOKEN = "t".repeat(40);
let container = "";
let url = "";
const work = mkdtempSync(join(tmpdir(), "lockfile-runner-e2e-"));

function docker(args, input) {
  const result = spawnSync("docker", args, { input, maxBuffer: 512 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`docker ${args.slice(0, 6).join(" ")} failed:\n${result.stderr.toString().slice(-4000)}\n${result.stdout.toString().slice(-2000)}`);
  return result.stdout;
}

/** Runs a shell script in the image with the case's repository mounted at /w/repo. On Linux its files belong to root, so it lets the test change them. */
function sh(dir, script) {
  return docker(["run", "--rm", "--user", "0", "--entrypoint", "sh", "-e", "HOME=/tmp/h", "-e", "COREPACK_ENABLE_DOWNLOAD_PROMPT=0", "-e", "CARGO_HOME=/tmp/cargo", "-e", "GOFLAGS=-mod=mod", "-v", `${dir}:/w`, "-w", "/w/repo", IMAGE, "-ec", `${script}\nchmod -R a+rwX /w`]).toString();
}

function writeFiles(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

async function runner(dir, changes) {
  const archive = docker(["run", "--rm", "--entrypoint", "tar", "-v", `${dir}:/w`, IMAGE, "-czf", "-", "-C", "/w", "repo"]);
  const json = Buffer.from(JSON.stringify({ changes }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  const response = await fetch(`${url}/v1/lockfiles`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: Buffer.concat([length, json, archive]) }).catch((error) => { throw new Error(`fetch failed: ${error.cause?.code ?? ""} ${error.cause?.message ?? error.message}`); });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

/** Builds a case directory: base files, a base lockfile made by `lock`, then the fix's changes. */
async function scenario({ name, files, lock, change, check }) {
  const dir = join(work, name);
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  writeFiles(repo, files);
  if (lock) sh(dir, lock);
  const changes = change(repo);
  const result = await runner(dir, changes);
  if (result.ok) {
    writeFiles(repo, Object.fromEntries(changes.filter((c) => !c.delete).map((c) => [c.path, c.content])));
    for (const file of result.files) {
      if (file.delete) rmSync(join(repo, file.path), { force: true });
      else writeFiles(repo, { [file.path]: file.content });
    }
    if (check) sh(dir, check);
  }
  return { result, repo };
}

const read = (repo, path) => readFileSync(join(repo, path), "utf8");
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

before(() => {
  container = docker(["run", "-d", "--rm", "-p", "127.0.0.1::8080", "-e", `LOCKFILE_RUNNER_TOKEN=${TOKEN}`, IMAGE]).toString().trim();
  const port = docker(["port", container, "8080"]).toString().trim().split("\n")[0].split(":").pop();
  url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    if (spawnSync("curl", ["-fs", `${url}/v1/health`]).status === 0) return;
    execFileSync(process.execPath, ["-e", "setTimeout(()=>{},200)"]);
  }
  throw new Error("runner did not start");
});

after(() => {
  if (container && !process.env.KEEP_RUNNER) spawnSync("docker", ["rm", "-f", container]);
  // Tools in the setup containers leave links (a .venv python) that Windows will not unlink.
  try { rmSync(work, { recursive: true, force: true }); } catch { /* temp dir; the OS cleans it */ }
});

describe("lockfile runner image", { concurrency: false }, () => {
  it("rejects requests without the token", async () => {
    const response = await fetch(`${url}/v1/lockfiles`, { method: "POST", body: "x" });
    assert.equal(response.status, 401);
  });

  it("npm: adds the dependencies a bumped version needs (axios 0.21.1 -> 0.30.0) and drops invented metadata", async () => {
    const { result, repo } = await scenario({
      name: "npm-axios",
      files: { "package.json": json({ name: "app", version: "1.0.0", dependencies: { axios: "0.21.1" } }) },
      lock: "npm install --package-lock-only --ignore-scripts",
      change: (dir) => {
        const lock = JSON.parse(read(dir, "package-lock.json"));
        lock.packages[""].dependencies.axios = "0.30.0";
        Object.assign(lock.packages["node_modules/axios"], { version: "0.30.0", resolved: "https://registry.npmjs.org/axios/-/axios-0.30.0.tgz", integrity: "sha512-invented" });
        return [
          { path: "package.json", content: json({ name: "app", version: "1.0.0", dependencies: { axios: "0.30.0" } }) },
          { path: "package-lock.json", content: json(lock) },
        ];
      },
      check: "npm ci --ignore-scripts --dry-run >/dev/null && npm ls --all --package-lock-only >/dev/null",
    });
    assert.ok(result.ok, result.reason);
    const lock = read(repo, "package-lock.json");
    assert.match(lock, /node_modules\/form-data/);
    assert.match(lock, /node_modules\/proxy-from-env/);
    assert.doesNotMatch(lock, /sha512-invented/);
  });

  it("npm: keeps a transitive version the fix raised only in the lockfile", async () => {
    const { result, repo } = await scenario({
      name: "npm-transitive",
      files: { "package.json": json({ name: "app", version: "1.0.0", dependencies: { axios: "0.21.1", "follow-redirects": "1.14.0" } }) },
      lock: `npm install --package-lock-only --ignore-scripts && node -e 'const f=require("fs");const p=JSON.parse(f.readFileSync("package.json"));delete p.dependencies["follow-redirects"];f.writeFileSync("package.json",JSON.stringify(p,null,2)+"\\n")' && npm install --package-lock-only --ignore-scripts`,
      change: (dir) => {
        const lock = JSON.parse(read(dir, "package-lock.json"));
        assert.equal(lock.packages["node_modules/follow-redirects"].version, "1.14.0");
        Object.assign(lock.packages["node_modules/follow-redirects"], { version: "1.15.6", resolved: "https://registry.npmjs.org/follow-redirects/-/follow-redirects-1.15.6.tgz", integrity: "sha512-made-up" });
        return [{ path: "package-lock.json", content: json(lock) }];
      },
      check: "npm ci --ignore-scripts --dry-run >/dev/null && npm ls --all --package-lock-only >/dev/null",
    });
    assert.ok(result.ok, result.reason);
    const version = JSON.parse(read(repo, "package-lock.json")).packages["node_modules/follow-redirects"].version;
    assert.ok(version.localeCompare("1.15.6", undefined, { numeric: true }) >= 0, `${version} ${JSON.stringify({ projects: result.projects, notes: result.notes })}`);
    assert.deepEqual(result.projects[0].kept, ["follow-redirects@1.15.6"]);
  });

  it("npm: refuses when the raised version is outside what dependents allow", async () => {
    const { result } = await scenario({
      name: "npm-impossible",
      files: { "package.json": json({ name: "app", version: "1.0.0", dependencies: { debug: "4.3.1" } }) },
      lock: "npm install --package-lock-only --ignore-scripts",
      change: (dir) => {
        const lock = JSON.parse(read(dir, "package-lock.json"));
        lock.packages["node_modules/ms"].version = "2.1.3"; // debug 4.3.1 pins ms 2.1.2 exactly
        return [{ path: "package-lock.json", content: json(lock) }];
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /ms 2\.1\.2 \(the fix needs 2\.1\.3 or later\)/);
  });

  for (const [manager, lock, check] of [
    ["pnpm", "corepack pnpm@9.15.9 install --lockfile-only --ignore-scripts", "corepack pnpm@9.15.9 install --frozen-lockfile --lockfile-only --ignore-scripts >/dev/null"],
    ["yarn-classic", "corepack yarn@1.22.22 install --ignore-scripts --modules-folder /tmp/nm >/dev/null", "corepack yarn@1.22.22 install --frozen-lockfile --ignore-scripts --modules-folder /tmp/nm2 >/dev/null"],
    ["yarn-berry", "printf 'nodeLinker: node-modules\\nenableScripts: false\\n' > .yarnrc.yml && corepack yarn@4.19.0 install --mode=update-lockfile >/dev/null", "corepack yarn@4.19.0 install --immutable --mode=skip-build >/dev/null"],
    ["bun", "bun install --lockfile-only --ignore-scripts >/dev/null", "bun install --frozen-lockfile --lockfile-only --ignore-scripts >/dev/null"],
  ]) {
    it(`${manager}: rebuilds the lockfile after a manifest bump`, async () => {
      const { result } = await scenario({
        name: manager,
        files: { "package.json": json({ name: "app", version: "1.0.0", private: true, dependencies: { axios: "0.21.1" } }) },
        lock,
        change: () => [{ path: "package.json", content: json({ name: "app", version: "1.0.0", private: true, dependencies: { axios: "0.30.0" } }) }],
        check,
      });
      assert.ok(result.ok, result.reason);
      assert.equal(result.projects[0].status, "regenerated");
      assert.equal(result.files.length, 1);
    });
  }

  const pyproject = (requests) => `[project]\nname = "app"\nversion = "0.1.0"\nrequires-python = ">=3.10"\ndependencies = ["requests==${requests}"]\n`;
  const poetryProject = (requests) => `[project]\nname = "app"\nversion = "0.1.0"\nrequires-python = ">=3.10,<4"\ndependencies = ["requests==${requests}"]\n\n[tool.poetry]\npackage-mode = false\n`;
  for (const [manager, files, lock, check] of [
    ["uv", { "pyproject.toml": pyproject("2.25.0") }, "uv lock -q", "uv lock --locked -q"],
    ["poetry", { "pyproject.toml": poetryProject("2.25.0") }, "poetry lock -q", "poetry check --lock"],
    ["pdm", { "pyproject.toml": pyproject("2.25.0") }, "pdm lock -q", "pdm lock --check"],
  ]) {
    it(`${manager}: rebuilds the lockfile after a dependency bump`, async () => {
      const { result } = await scenario({
        name: manager,
        files,
        lock,
        change: (dir) => [{ path: "pyproject.toml", content: read(dir, "pyproject.toml").replace("2.25.0", "2.32.3") }],
        check,
      });
      assert.ok(result.ok, result.reason);
      assert.equal(result.projects[0].status, "regenerated");
    });
  }

  it("pipenv: updates the changed package in Pipfile.lock", async () => {
    const { result, repo } = await scenario({
      name: "pipenv",
      files: { Pipfile: '[[source]]\nurl = "https://pypi.org/simple"\nverify_ssl = true\nname = "pypi"\n\n[packages]\nrequests = "==2.25.0"\n\n[requires]\npython_version = "3.12"\n' },
      lock: "uv python install 3.12 -q && pipenv --python \"$(uv python find 3.12)\" lock >/dev/null 2>&1",
      change: (dir) => [{ path: "Pipfile", content: read(dir, "Pipfile").replace("==2.25.0", "==2.32.3") }],
    });
    assert.ok(result.ok, result.reason);
    assert.match(read(repo, "Pipfile.lock"), /"version": "==2\.32\.3"/);
    assert.match(read(repo, "Pipfile"), /^requests = "==2\.32\.3"$/m, "the Pipfile keeps the fix's pin");
  });

  it("pip-compile: keeps a transitive pin the fix wrote into the compiled file", async () => {
    const { result, repo } = await scenario({
      name: "pip-compile",
      files: { "requirements.in": "requests==2.31.0\n" },
      lock: "uvx -q --python 3.12 --from pip-tools==7.7.0 pip-compile -q --output-file=requirements.txt requirements.in && sed -i 's/^urllib3==.*/urllib3==1.26.18/' requirements.txt && sed -i 's/^idna==.*/idna==3.4/' requirements.txt",
      change: (dir) => [{ path: "requirements.txt", content: read(dir, "requirements.txt").replace(/^idna==.*$/m, "idna==3.7") }],
    });
    assert.ok(result.ok, result.reason);
    const out = read(repo, "requirements.txt");
    const idna = /^idna==(\S+)/m.exec(out)?.[1];
    assert.ok(idna && idna.localeCompare("3.7", undefined, { numeric: true }) >= 0, `${out} ${JSON.stringify({ ...result, files: undefined })}`);
    assert.match(out, /^urllib3==1\.26\.18/m, "unrelated pins stay where they were");
  });

  it("requirements.txt: refuses pins pip cannot install together", async () => {
    const { result } = await scenario({
      name: "requirements-conflict",
      files: { "requirements.txt": "requests==2.20.0\n" },
      change: () => [{ path: "requirements.txt", content: "requests==2.20.0\nidna==3.7\n" }],
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /pip could not rebuild requirements\.txt/);
  });

  it("cargo: adds a new crate to Cargo.lock", async () => {
    const { result } = await scenario({
      name: "cargo",
      files: { "Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "=1.0.9"\n', "src/main.rs": "fn main() {}\n" },
      lock: "cargo generate-lockfile -q",
      change: (dir) => [{ path: "Cargo.toml", content: read(dir, "Cargo.toml").replace("=1.0.9", "=1.0.11").concat('ryu = "1"\n') }],
      check: "cargo metadata --locked --format-version 1 >/dev/null",
    });
    assert.ok(result.ok, result.reason);
  });

  it("go: refreshes go.sum after a go.mod bump", async () => {
    const { result } = await scenario({
      name: "go",
      files: { "go.mod": "module example.com/app\n\ngo 1.22\n\nrequire golang.org/x/text v0.3.7\n", "main.go": 'package main\n\nimport _ "golang.org/x/text/language"\n\nfunc main() {}\n' },
      lock: "go mod tidy",
      change: (dir) => [{ path: "go.mod", content: read(dir, "go.mod").replace("v0.3.7", "v0.14.0") }],
      check: "GOFLAGS=-mod=readonly go list ./... >/dev/null && go mod verify >/dev/null",
    });
    assert.ok(result.ok, result.reason);
    assert.ok(result.files.some((file) => file.path === "go.sum"));
  });

  it("bundler: relocks after a Gemfile bump", async () => {
    const { result, repo } = await scenario({
      name: "bundler",
      files: { Gemfile: 'source "https://rubygems.org"\ngem "rack", "2.2.3"\n' },
      lock: "bundle lock >/dev/null",
      change: (dir) => [{ path: "Gemfile", content: read(dir, "Gemfile").replace("2.2.3", "2.2.8.1") }],
    });
    assert.ok(result.ok, result.reason);
    assert.match(read(repo, "Gemfile.lock"), /rack \(2\.2\.8\.1\)/);
  });

  it("composer: relocks only the changed package", async () => {
    const { result, repo } = await scenario({
      name: "composer",
      files: { "composer.json": json({ require: { "psr/log": "1.1.3", "psr/container": "1.0.0" } }) },
      lock: "composer update --no-install --no-scripts --no-plugins -q",
      change: () => [{ path: "composer.json", content: json({ require: { "psr/log": "1.1.4", "psr/container": "1.0.0" } }) }],
      check: "composer validate --no-check-publish --no-check-all -q",
    });
    assert.ok(result.ok, result.reason);
    const lock = JSON.parse(read(repo, "composer.lock"));
    assert.deepEqual(lock.packages.map((p) => `${p.name}@${p.version}`).sort(), ["psr/container@1.0.0", "psr/log@1.1.4"]);
  });

  it("reports ecosystems it cannot rebuild without blocking the fix", async () => {
    const { result } = await scenario({
      name: "unsupported",
      files: { "app.csproj": "<Project/>\n", "packages.lock.json": "{}\n" },
      change: () => [{ path: "packages.lock.json", content: '{"version":1}\n' }],
    });
    assert.ok(result.ok);
    assert.equal(result.projects[0].status, "unsupported");
    assert.deepEqual(result.files, []);
  });

  it("refuses to write through a symbolic link in the repository", async () => {
    const dir = join(work, "symlink");
    mkdirSync(join(dir, "repo"), { recursive: true });
    writeFiles(join(dir, "repo"), { "package.json": json({ name: "app", version: "1.0.0" }) });
    sh(dir, "ln -s /app/dist/server.js package-lock.json");
    const result = await runner(dir, [{ path: "package-lock.json", content: "{}" }]);
    assert.equal(result.ok, false);
    assert.match(result.reason, /symbolic link/);
  });
});
