# Bankai Desktop shell

This Electron shell hosts the existing Bankai web application and provides a separate, isolated browser window for a user's Jenkins site. It does not bundle or replace the Bankai backend. By default it loads the active Railway staging frontend at `https://bankai-frontend-staging.up.railway.app`. The frontend proxies `/api` to the Railway backend, so sign-in and OAuth use the same origins and configured callback routes as the web app.

## Development

1. From this directory, install the desktop dependencies: `npm install`.
2. Run `npm start` to open the Railway-hosted Bankai app inside the desktop shell.

To work against a local frontend, start Vite and run `npm run start:local`. Local frontend builds must set `VITE_API_BASE_URL` to the API they should use. OAuth will only succeed when the chosen backend/frontend callback origins are registered with Supabase and the OAuth providers; use `npm start` for the normal deployed OAuth flow.

## Packaging

The Bankai mark is maintained in `build/icon.svg`, with PNG/ICO/ICNS platform assets in the same folder. Install dependencies, then use `npm run package:win`, `npm run package:mac`, or `npm run package:linux` on the matching operating system. electron-builder writes installers under `release/bankai-desktop`.

To build from Windows using a hosted Mac, push the workflow to the repository's default branch, open **Actions → Build Bankai for macOS → Run workflow**, and download **Bankai-macOS-universal** from the completed run. Extract the DMG, open it on a Mac, and drag Bankai into Applications. The build includes Intel and Apple Silicon support. The workflow produces a test installer without Developer ID signing or notarization. Run it with **signed** to sign and notarize; add **publish** to upload the DMG, the update zip and `latest-mac.yml` to the existing `bankai-desktop-v<version>` release so installed Mac copies update themselves. You rarely need to run it by hand: when a push to `main` raises the version in `package.json`, Build and Deploy publishes the Windows release and then calls this workflow for it. With the five Apple signing secrets set it publishes the signed, notarized build; without them, the unsigned beta. Both come with the update zip and `latest-mac.yml`. A Developer ID signed Mac copy updates through electron-updater. macOS refuses unsigned updates through it, so an unsigned copy uses Bankai's own updater (`mac-self-updater.cjs`): it downloads the zip, checks its size and SHA-512 against `latest-mac.yml` and that it is Bankai at that version, and swaps it into place when Bankai is idle in the menu bar, is quit, or the user clicks **Restart Now** in **Bankai › Check for Updates…**, restoring the old app if the swap fails. The checksum comes from the same release, so it catches broken downloads, not a tampered release; only Apple signing proves an update's origin. When Bankai cannot replace itself (not an administrator, or not run from a writable Applications folder), Check for Updates offers the new DMG instead. Each version is built for the Mac once: later pushes see its files on the release and skip the Mac build. On a Mac, Bankai finds the docker CLI in `~/.docker/bin`, `/usr/local/bin`, `/opt/homebrew/bin` or inside Docker.app, and starts a stopped Docker Desktop; it does not install Docker Desktop on macOS. Pull-request images build for the computer's own CPU, which the local kind verification needs. To build Intel/AMD images on an Apple Silicon Mac for servers that run them, set `BANKAI_IMAGE_PLATFORM=linux/amd64` before Bankai connects Jenkins (an app opened from Finder only sees it after `launchctl setenv BANKAI_IMAGE_PLATFORM linux/amd64` and a restart of Bankai). It is read when Bankai creates its CI agent, so set it before the first Jenkins connect.

Set `BANKAI_WEB_URL` at launch to select another Bankai frontend origin. Railway currently has the frontend and backend deployed in staging; its production environment has no services configured. The staging frontend routes `/api` to the backend over Railway's private network, so the desktop shell does not need Railway secrets or API keys. A production release still needs code signing/notarization, installer update strategy, and a published download URL; those release operations are not performed by this scaffold.

## Desktop behavior

- Authentication and the regular Bankai pages use the same web application and its existing session-cookie flow.
- Project deep links use `bankai://open?project=<project-id>` and open the Jenkins page for that project.
- Jenkins opens in a separate Electron window with its own persistent session partition, so Jenkins sign-in cookies remain separate from Bankai's.
- The renderer receives only a narrow context-isolated bridge. Jenkins addresses must use HTTPS, except localhost during local Jenkins use. Cross-origin navigation inside the Jenkins window is blocked.
- Jenkins credentials are entered on the desktop Jenkins page, checked against the Jenkins API, and encrypted with Electron's OS-backed `safeStorage` on this computer. Credentials are not sent to Bankai services.
- Bankai discovers Jenkins jobs, lets each repository select a build job, starts it with Jenkins' CSRF crumb when required, and reports its queued/running/result state with a link to the build in the Bankai browser.
- With Jenkins enabled, the desktop claims queued remediation PR checks, creates a pinned checkout job in the repository checks folder, reports build progress/results to Bankai, retrieves a bounded and redacted failure log, and can stop an active Jenkins build.
- Clear build/test failures can trigger at most two targeted AI retry commits on the same PR. The AI never merges; setup failures, ambiguous output, commit mismatches, and exhausted retries return to review.
- The per-project Jenkins preference is stored in the frontend's local storage. Choosing skip does not alter the existing scan, triage, remediation, or PR routes.

Automated remediation retries are implemented in Phase 5. PR evidence attachment and deployment orchestration remain later phases. The Windows/macOS/Linux package commands above create installers locally; a published desktop release is still required for the web download link to distribute an updated shell.

## Direct PR verification

Roll out the backend, frontend and Desktop together. Existing multibranch jobs are left intact. New Bankai requests create a dedicated folder and a job per PR revision. No GitHub Branch Source scan is needed. Existing webhooks on old jobs may still trigger independent builds.

The Bankai operator configures one installable GitHub App with repository Contents read, Pull requests read, Checks write, and Issues write permissions. Put its ID, slug and private key in the backend secret store using the names in `backend/.env.example`; each repository owner must approve the app installation and any permission updates. Bankai uses repository-scoped installation tokens for Jenkins checkouts and evidence comments. Managed Jenkins sources disable the duplicate native Commit Status publisher, so no Commit statuses permission is required; Bankai publishes the authoritative PR check through Checks API. Public checkouts can still use anonymous Git. Desktop refreshes a repository-only, read-only checkout token before submitting each build. If Jenkins waits beyond its lifetime, retry from Bankai to obtain a fresh token.

Jenkins needs Folders, Credentials, Git and Pipeline plugins, and the connected Jenkins account needs permission to create/configure jobs and manage credentials in the Bankai folder. Restrict write access to this folder to trusted administrators. Run PR workloads on isolated agents without deployment secrets or controller access. Use the approved Jenkinsfile to select that agent. Fork PRs, stale heads, and PRs changing the root Jenkinsfile are held for review. Review and merge initial Jenkinsfile proposals before enabling checks.
