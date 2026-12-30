# Architecture decisions

Decisions for sprint S02 (modular architecture). Each one says what is true today and what is only planned. Schrift (scanning) is now a module inside the backend, see [SCHRIFT_ARCHITECTURE.md](SCHRIFT_ARCHITECTURE.md). Soul King (memory) has not been started.

## 1. Contracts are a module inside the backend first

**Decision.** What crosses a service boundary is defined once, in `backend/src/contracts/`. It holds schemas and types, depends on zod alone, and a test enforces that. `kido-v1.schema.json` is generated from it for other languages.

**Why not `packages/contracts` now.** Railway builds the backend from `/backend` alone, so a package outside that folder would not be in the image. Moving it needs a new build root for the backend and a workspace-aware lockfile. That is a separate change, tried on staging first.

**Compatibility.** Kido reports `schema_version`. Bankai refuses another major version. New optional fields raise the minor one. A result that departs from the contract is logged by field name and still used, so this change cannot stop runs that work today. Refusing such results is a later decision, once the logs show none.

## 2. Deployment entry points stay fixed

The backend's Railway start command imports `dist/worker.js` and then `dist/server.js`. Both files must keep those paths until the service settings change with them. Bankai's API and its workers therefore share one process and one container today.

**Planned.** The API and the workers become two services built from the same image. Order: create the worker service on staging, confirm it takes jobs, then remove the worker from the API's start command. Queues are shared, so both can run during the switch.

## 3. PostgreSQL is the source of truth for jobs

**Today.** Scans and fixes are BullMQ jobs in Redis. Pipeline evidence already uses a database outbox (`20261207150000_pipeline_evidence_outbox.sql`).

**Planned.** A `job_runs` table owns the identity, lease, state and cancellation of each scan and fix. Redis only wakes workers. Rules:
- The same request creates one job.
- A worker whose lease expired cannot publish a result.
- A job names its project, and every write checks it.

## 4. Untrusted code gets its own runner

Code from a customer's repository, including its build and its dependencies' install steps, runs only in an isolated, short-lived runner without Bankai's secrets. The lockfile runner already works this way.

**Scans.** Scanners only read the code, but they read hostile files. `schrift/core/sandbox.ts` can run each scan in a Railway sandbox, a virtual machine of its own that is destroyed afterwards. It is off until its three settings exist ([RAILWAY_COMPATIBILITY.md](RAILWAY_COMPATIBILITY.md)). The sandbox runs the backend's own image, so the scanners and rules are the same. It gets the code and no secret, and reaches only the servers the scanners get their data from. If it fails, the scan fails: it never runs in the backend instead.

**Live tests.** An app is started in a sandbox of the same kind, with one more lock: its containers have no way out of the machine's inner network, and installs reach only package registries (`schrift/dynamic`). ZAP attacks it from inside that network. Only a person can start one.

**Kido's tests.** Choosing their runner is open, and needs a cost decision by the founder.

## 5. Kido proposes, Bankai decides

Kido never commits, pushes or merges. Bankai accepts a change set only for the exact commit it pinned. Without a ready command sandbox, Bankai shows a fix as "Not tested". People merge pull requests.

## 6. The end-to-end test uses real services and a scripted model

`backend/e2e` runs Bankai's client against the real Kido service. Only the model's replies are scripted, so it is free and repeatable. It uses a synthetic repository, or the vulnerable playground through `PLAYGROUND_DIR`. The playground is private, so its files must not be copied here.
