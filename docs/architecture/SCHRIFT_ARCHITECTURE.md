# Schrift: finding vulnerabilities

Schrift scans one exact commit of a repository and returns findings. It lives in `backend/src/modules/schrift/` and runs in the worker, as the code did before. It is a module, not a service. With `core/sandbox.ts` configured, the scanners run in a machine of their own for each scan ([decision 4](ARCHITECTURE_DECISIONS.md)); the worker fetches the code, starts the machine and checks what comes back.

| Folder | Holds |
|---|---|
| `index.ts` | What the rest of Bankai may use: `scanRepository`, the checks on whether a missing finding is gone, and their types |
| `core/` | Fetching the commit, running the scanners, turning results into findings, fingerprints, and what a scan proves (`evidence.ts`) |
| `static/` | Semgrep, Bandit, Gitleaks (and a reader for CodeQL results, which Bankai does not run) |
| `dependency/` | Trivy, npm audit, pip-audit, OSV, and the safe reading of Python requirements |
| `profiling/` | How the repository is built and run (`profile.ts`). Reads files only |
| `dynamic/` | Installs, starts, tests with a browser, ZAP and Schemathesis, and stops approved apps in a sandbox |
| `correlation/` | Which findings in the code may cause a problem of the running app (`match.ts`), and what changed between two live tests (`compare.ts`). Pure functions |
| `reporting/` | The scan comment on a pull request, and the SARIF export. The only part that may use the database and GitHub |

## Rules

`backend/src/modules/boundaries.test.ts` enforces these:
- Modules do not import controllers, routes, middleware or jobs.
- The rest of Bankai imports only `index.ts` and `reporting/`.
- Outside `reporting/`, Schrift uses no database, settings or GitHub client. It takes types from `findings` and `integrations`, and the logger from `lib/`.
- Schrift and Quincy do not import each other.

Fingerprints are stored in customers' projects, so the way `core/finding.ts` makes them must not change.

## When a missing finding is resolved

A scanner also reports nothing when it did not look. `modules/orchestration/absent-findings.ts` resolves a finding only when all of this holds, both after a full scan and before a fix starts:

1. The finding came from a scanner Bankai runs. Imported findings are never judged.
2. The scanner finished and read the file, or the file no longer exists. Gitleaks, OSV and pip-audit do not list every file, so for them finishing is enough.
3. The same rule did not start to match in another file.
4. The scans are comparable. If the scanner, rules, advisories and ignore settings are exactly the same, they are. Otherwise Bankai scans the commit where the finding was last seen again, and today's scanner must report it there.
5. No new comment or setting tells the scanner to ignore it.

Anything else leaves the finding open, and its `rationale` says what is missing. Most advisory data has no version, so those findings always need the second scan. A Semgrep finding whose rule Bankai no longer runs stays open for the same reason, and the re-check of its fix is "untested". Trivy does not list files it only searched for secrets, so those findings usually stay open.

`scans.scanner_runs` holds each scanner's version, rules, advisories, status, start, duration and error. `findings.scanner_provenance` holds every place a finding was seen (at most 100 per scanner), because a fingerprint leaves out the line.

## Semgrep's rules

Bankai scans with its own copy in [`backend/semgrep-rules/`](../../backend/semgrep-rules/README.md) and downloads none. That file lists where the rules come from and their licences. A rule's folder and name are part of its fingerprint, so rules must not be moved or renamed.

When a rule goes away, its findings can never be proven fixed. If a rule of today reports the same weakness (CWE) on the same line of the commit where the finding was last seen, the finding is marked as replaced: `source_status` is `replaced-by-newer-rule` and its bucket stays. `modules/findings/replaced.ts` decides what counts as open. A replaced finding is neither open nor fixed, and it is not counted. A finding with a ticket is never marked. `static/retired-semgrep-rules.ts` holds the weakness of the old rules, so removing a rule means adding it there.

## SARIF export

`GET /api/projects/:projectId/findings?format=sarif`, and "Export SARIF" in AI Triage, give the open findings of Bankai's own scans as SARIF 2.1.0 (`reporting/sarif.ts`). Uploaded findings, replaced findings and live tests are not in it.

- There is one run for each scanner, also when it found nothing. A scanner that failed, was skipped or did not run has `executionSuccessful: false` and a note, because a run without results looks clean.
- `partialFingerprints` holds Bankai's fingerprint, so another tool recognises a finding in a later export.
- A finding's lines belong to the commit in `lastSeenCommit`, which can be older than the last scan.

## Repository profile

Each scan also works out how the repository is built and run: its Node.js and Python apps, their framework, commands, port, language version, routes with the names they read from a request, the databases they need and the settings they read. It is worked out by reading files. Nothing is installed, built or started.

- **Supported:** Express, Fastify, NestJS, Next.js, FastAPI, Flask and Django. Anything else is listed as not supported, with the reason.
- **No values:** a profile holds the names of settings, never their values, and never the text of a script. Commands are put together from fixed words and checked names, because the repository is untrusted.
- **One version:** a repository often states a range, or a version its own packages cannot use. `versions.ts` picks one that fits everything it knows, and says so when none does.
- **Full addresses:** `routes.ts` follows routers to where they are mounted. When it cannot, the route is marked, because a prefix may be missing.
- **A guess:** every item says which file or rule it comes from. What was not found is empty, never assumed. The exceptions are a framework's default port and Bankai's default version, which say so.
- **One commit:** a profile belongs to one commit and never changes. Bankai only shows the one of the last scanned commit on the default branch.
- **Approval:** an owner or admin approves the version, commands, port and databases per app, in the project's settings, and can add made-up values for settings. Everyone in the project can read those, so what looks like a real key is refused. An approval counts for its commit only. For a later commit it only fills in the form.

A profile that cannot be worked out or saved never fails a scan. `modules/orchestration/repository-profile.ts` saves it. What runs from a profile uses the approval, never the guess. Raise `PROFILER_VERSION` when the same commit would give a different profile.

## What a scan may reach

In a sandbox, `core/scan-guard.ts` starts first, as root. It lets the scan's user reach nothing but a proxy on the same machine, then starts the scan as that user. The proxy (`core/scan-network.ts`) connects only to the servers in `SCAN_HOSTS`, over HTTPS. If the limit cannot be set, the scan fails.

- A scanner that asks for another server, such as a Maven repository named in a `pom.xml`, is refused. The scanner's run then says so ("partly checked"), and a finding that such a server could hide is not called gone (`couldNotReach` in `core/evidence.ts`).
- Maven Central refuses a computer that asks too much. Trivy then asks its copy at Google. If that refuses too, Trivy runs again without Maven lookups, and the scan is "partly checked" in the same way. `.github/scripts/scan-maven.sh` tests both.
- `.github/scripts/scan-network.sh` compares a scan with and without the guard, and puts hostile code in place of the scan.

## Adding a scanner

1. Add a file to `static/` or `dependency/` with the scanner's arguments and a function that reads its output.
2. Register the function in `core/normalize.ts` and start the scanner in `core/scan.ts`.
3. If it only mentions files it could not read, or says which it read, add it to `core/files-read.ts`. Otherwise a fix that breaks a file looks like a fix that works.
4. If it needs a server, add it to `SCAN_HOSTS` in `core/scan-network.ts`. Install a pinned version in `backend/Dockerfile`, and add the scanner to `core/evidence.ts`, `core/tools.ts` and, if a repository can silence it, `core/silencers.ts`.
5. Add its output to `backend/src/regression/repo-scan.test.ts`.

A scanner must never run the repository's code or read its settings as instructions.

Comparing a scan with earlier findings and updating tickets is not Schrift's work. That is `modules/orchestration/`.

## Running an app

`dynamic/` starts what a person approved, for exactly the commit they approved. `orchestration/live-run.ts` reads the approval and saves the result in `live_tests`.

An owner or admin starts a test with "Run live test" in AI Triage. That adds a row to `live_tests`; the worker looks for waiting rows every 15 seconds and carries out one at a time. There is no Redis queue for it. A test that a restart cut off is ended as failed after 45 minutes. `MONTHLY_TESTS` in `live-run.ts` limits what the tests can cost.

1. `machine.ts` creates a Railway sandbox for this one run, with the scan sandboxes' project and token, and always destroys it. Without those settings it fails: an app never runs in the backend.
2. Each app gets its own copy of the code, one app after the other. Its containers have no privileges, their own user, and limits on memory, processor, processes and time.
3. Install and build run on a network whose only exit is a filter that knows the npm and PyPI hosts.
4. The app and its empty databases run on a network without an exit. The first HTTP answer on the approved port, with any status, counts as started.
5. Containers, networks and files are removed before the next app.

Before any code of the app runs, the runner itself tries to leave both networks. If it reaches anything, or cannot tell, the run stops.

**Results:** `ran` means installed, started, answered and stopped, and nothing about security. Everything else is `could_not_test`, with the step and the reason. When the machine itself fails there is no result at all. An app's output is untrusted text.

**Limits:** 20 minutes per run. Apps of one repository cannot reach each other, databases start empty, and Kafka and Elasticsearch are not supported. Packages from other places than npm and PyPI, such as a Git address, cannot be installed.

### Pages in a real browser

Before ZAP, Chromium opens the start page, every known address and the links on them (`browse.js`, with the library Playwright). The image is one exact version of Playwright's own, on the app's closed network.

- Requests that a page's code sends, and its forms, become routes for the other tests, when the running app has them. A single-page app often shows its routes only there.
- Then each known input of a page's address, and the part after `#`, gets a harmless marker. It is reported only when the browser ran it as code, so it is not a guess. ZAP cannot see this when the page's own code is at fault.
- It clicks nothing and sends no form. What appears only after a click is not tested.
- The test is `partial` when time ran out, an address did not open, the login failed, or pages load code from another site, because the network is closed.
- For a problem in the page's own code no route is to blame, so it is matched only with low confidence.

### Testing with ZAP

ZAP is pinned to one exact image and runs on the app's closed network, so it can reach the app and nothing else. It gets the routes the profile found, with a harmless value for every input; it follows links only when no route is known. Rules that send attacks are a fixed list in `zap.ts`.

- A test is `complete` only when ZAP finished in time, the app was still running, every problem was kept, every database the code uses was allowed, and at least one known route worked. Otherwise it is `partial` or `failed`, with a reason. Complete does not mean safe.
- The approval may hold a made-up test account. Bankai then signs up when asked to, signs in, visits every route without and with the session, and gives the session to ZAP. Logout routes are left out. A token in the answer counts as a login; a cookie counts only when a wrong password gets another answer.
- A login that failed, or that ended during the test, makes the test `partial`. The session is never part of a result.
- The result says how many known routes answered, how many asked for a login and how many gave only server errors, because the last two were not really tested. A route counts as opened by the login when it refused, or twice gave a server error, without one.
- A problem's fingerprint covers the app, rule, method, route and input, not the attack, so it is the same in a later test.
- Results are not findings. They make no tickets.

`npm run test:runner` tries it with made-up apps, one of them hostile. It changes the firewall and needs root, so only the `app-runner` job on GitHub runs it.

### Routes from the app's own description

Before the tests, `spec.py` looks for OpenAPI and Swagger descriptions, as JSON or YAML: files in the app's folder, and the usual addresses of the running app. It runs in Schemathesis's image, because that can read YAML.

- A description can be old or about another app. A route that only a description names is tested when it answers unlike an address beside it that no app has. The others are counted as not found.
- A route that also the code shows keeps its place in the code and gets the inputs only the description names.
- A route from a description has no file or line, so its problems are not matched with findings.
- The result's `described` says what was read, added and not found.

### Unexpected values with Schemathesis

After ZAP, Schemathesis (also one exact image, on the same closed network) sends the routes values they do not expect, and reports server errors. Bankai describes the routes to it from the profile, with every input as optional text.

- It gets only routes that work with ordinary values. A route that already fails would say nothing.
- The values are the same in every test of a commit, and a problem keeps its fingerprint as long as its route does.
- Its own report says `complete` even after the app crashed. Bankai therefore looks at why it ended, at the routes it tried and at requests without an answer, and names their routes. An answer with a very long header, such as a cookie that repeats a long value, is read like any other. Anything missing makes it `partial`.
- A body that causes a server error is sent again to an address no route has. When it fails there too, and an ordinary body does not, the cause is code every request passes. Bankai then reports it once for the app and blames no route.
- Bankai reads the tool's record of all requests, because its short report has only the first error of each route.
- An app counts as tested only when all its tests are complete.

### Matching with findings in the code

When a live test ends, `correlation/match.ts` looks for findings of the same commit that may be the cause of each problem. It follows fixed rules and uses no AI.

| Confidence | When |
|---|---|
| High | The same kind of weakness, in the code of the route that answered |
| Medium | Another kind of weakness in that code, or the same package as a library in a page |
| Low | Any known kind of weakness in the code of a route that crashed; or the same kind elsewhere in the app, in code that belongs to no other route, when there are at most three |

- Several candidates stay several links. A problem without a link says why. That does not make it less real.
- A route's code is taken to run from the line that registers it to the next route in the file, at most 60 lines. A handler in another file is matched with low confidence at most, unless a recorder saw it run.
- A link holds the finding's fingerprint, so it still points at the finding when later commits move the code.
- Links are saved in the live test's result. They change no finding, ticket or fingerprint, and never close anything.
- `correlation/compare.ts` compares a test with the one before. It refuses when the tool's version, the allowed databases or the login differ, and draws no conclusion from a test that was not complete.

### Which code ran

A person can allow this for each app in its approval (`trace`); it is off by default. After all tests, Bankai starts the app once more with a recorder inside it and calls each route on its own, twice.

- Node.js: `NODE_OPTIONS` loads `record.js`, which uses the engine's own coverage. Source maps lead back to the TypeScript. Python: `PYTHONPATH` loads `sitecustomize.py`, which uses the interpreter's trace function.
- A line belongs to a route when it ran both times, and not for an address that no app has.
- `match.ts` then also links findings on those lines, in any file. The result keeps the names of the files, not the lines.
- The recorder is in the same process as the app, so the app could forge what it says. It only helps to link findings that a scan made. It never proves, removes or closes one, and the tests before it do not depend on it.
- It is not interactive scanning: it does not follow values through the code.
