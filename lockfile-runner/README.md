# Bankai lockfile runner

A remediation model can change a manifest correctly and still produce a lockfile that `npm ci`,
`pip install --require-hashes` or `cargo build --locked` rejects: it cannot know registry integrity
hashes or the dependencies a new version brings with it. Bankai therefore never commits a lockfile a
model wrote. Before committing a fix that touches a manifest or lockfile, the backend sends the
repository at the fix's base commit, plus the fix's changes, to this service. The service rebuilds each
affected lockfile with that ecosystem's own package manager and returns the files to commit.

## What it does with a job

1. Extracts the repository archive and applies the fix's changes.
2. Finds the project each changed manifest or lockfile belongs to. Workspaces resolve to the root
   lockfile.
3. Reads which package versions the fix raised in its own lockfile, then resets that lockfile to
   the base commit's version.
4. Runs the package manager in lockfile-only mode, then checks that every raised package is still
   at or above the fix's version. If one isn't, the runner runs the manager's targeted upgrade. If
   it still can't keep the version, the job fails and names the package: the fix needs an override
   in the manifest.
5. Returns the lockfiles that differ from what the fix proposed.

| Ecosystem | Lockfile | Rebuilt with |
|---|---|---|
| npm | `package-lock.json`, `npm-shrinkwrap.json` | `npm install --package-lock-only` (npm 6 for v1 lockfiles, or the `packageManager` version) |
| pnpm | `pnpm-lock.yaml` | `pnpm install --lockfile-only --ignore-pnpmfile` |
| Yarn classic / Berry | `yarn.lock` | `yarn install` / `yarn install --mode=update-lockfile` |
| Bun | `bun.lock` | `bun install --lockfile-only` |
| uv, Poetry, PDM | `uv.lock`, `poetry.lock`, `pdm.lock` | `uv lock`, `poetry lock`, `pdm lock --update-reuse` |
| Pipenv | `Pipfile.lock` | `pipenv upgrade <changed>` (or `pipenv lock`) |
| pip-tools / `uv pip compile` | compiled `requirements*.txt` | the command recorded in the file's header |
| pip | plain `requirements*.txt` | checked with `uv pip compile`: conflicting pins fail the fix |
| Cargo | `Cargo.lock` | `cargo update --workspace` |
| Go | `go.sum` (and `go.mod`, `vendor/`) | `go mod tidy` (+ `go mod vendor`) |
| Bundler | `Gemfile.lock` | `bundle lock` |
| Composer | `composer.lock` | `composer update <changed> --with-all-dependencies --minimal-changes --no-install` |

NuGet, Gradle, SwiftPM, Dart, Mix, CocoaPods, Nix and Conan lockfiles are reported as not rebuilt
and committed as the fix wrote them, so CI checks them. `bun.lockb` (binary) is refused.

## Isolation

No lifecycle or install scripts run: `--ignore-scripts`, `YARN_ENABLE_SCRIPTS=0`, Composer's
`--no-scripts --no-plugins`, and pnpmfiles and repository-supplied Yarn binaries or plugins are
ignored. Some resolution still executes third-party code: a Gemfile is Ruby, and Python source
distributions are built to read their metadata. So the service:

- holds no secret except `LOCKFILE_RUNNER_TOKEN`. It never receives GitHub, database or AI
  credentials: the backend streams it the archive itself.
- runs one job at a time in a fresh directory, with a fresh `HOME`, caches and config for every
  tool.
- kills every process the job started, and deletes the job's files, before taking the next job.
- never writes through a symbolic link from the repository.

Deploy it as its own service. Do not add it to the backend image.

## Deploying

```sh
docker build -t bankai-lockfile-runner lockfile-runner
```

On Railway, create a service with root directory `lockfile-runner/` (it uses `railway.toml`) and
set `LOCKFILE_RUNNER_TOKEN` to a random string of 32+ characters. On the backend, set:

- `LOCKFILE_RUNNER_URL`: the runner's address, e.g. `http://lockfile-runner.railway.internal:8080`.
- `LOCKFILE_RUNNER_TOKEN`: the same token.

Without `LOCKFILE_RUNNER_URL`, the backend falls back to repairing npm lockfiles from the
registry. Other lockfiles are then committed as the fix wrote them.

Optional variables: `PORT` (8080), `LOCKFILE_RUNNER_JOB_TIMEOUT_MS` (20 minutes),
`LOCKFILE_RUNNER_MAX_ARCHIVE_BYTES` (512 MB), `LOCKFILE_RUNNER_MAX_EXTRACTED_BYTES` (4 GB).

## Protocol

`POST /v1/lockfiles` with `Authorization: Bearer <token>`. The body is a 4-byte big-endian length,
then the JSON job `{"changes":[{"path","content"} | {"path","delete":true}]}`, then the repository
`.tar.gz` exactly as GitHub's tarball endpoint serves it (one top-level directory). The response is
`{ ok, files, projects, notes }`, or `{ ok: false, reason, projects, notes }`. `GET /v1/health` is
unauthenticated.

## Tests

```sh
npm test            # unit tests
npm run test:image  # builds the image, then runs every ecosystem against the real registries
```
