# CD verification implementation plan

Build CD verification as the last stage of the existing Jenkins deployment job. Jenkins checks what is actually running in the selected environment. Bankai Desktop reads the result from that Jenkins build. Bankai records the outcome on the remediation ticket and pull request.

## Implementation order

1. **Agree on what “Verified” means.** For v1, require two pieces of evidence from the same deployment. First, the running app or deployment platform identifies the version serving traffic, for example through a version endpoint that returns the Git commit. Second, the app passes the health checks configured for that environment. The commit passed *into* Jenkins tells Bankai what to expect. The version read *after* rollout tells Bankai what actually shipped.

2. **Define the Jenkins report.** The deployment job should archive a small report with the repository, environment, observed commit, deployment outcome, required check results, and timestamps. Record whether deployment completed before starting the checks. That lets Bankai display **Deployed · Health check failed** even if Jenkins marks the overall build as failed. Start with one staging job and one readiness check.

3. **Add backend storage and result handling.** Extend the existing pipeline reporting flow with a verification record tied to the pipeline run and Jenkins deployment build. Capture the expected commit, environment, and required checks when the attempt starts. Compare incoming evidence against those saved values. Accept repeated copies of the same report once, flag conflicting reports for review, and prevent an older build from replacing the result for a newer PR commit.

4. **Connect Bankai Desktop.** Add an opt-in to the existing Jenkins deployment setup. The user selects the environment and sees what the selected job must report. Desktop monitors the deployment build through its existing Jenkins connection, reads its archived report, and sends the result to Bankai. If Desktop disconnects, it should resume by looking up the same build. Reconnecting must never trigger another deployment.

5. **Show the outcome where users review the fix.** Display deployment and verification separately on the ticket, and update the existing PR evidence comment with the environment, commit, check outcome, and Jenkins build link. A failed required check shows **Failed**. A missing report, wrong version, or wrong environment shows **Needs review** with the reason. Jobs without verification enabled show **Not configured**.

6. **Pilot the full flow in staging.** Exercise a healthy rollout, a failed deployment, a failed readiness check, and a healthy app still serving the previous commit. Then disconnect Desktop during a run and deliver the same result twice. The pilot passes when only the correct healthy version earns **Verified**, failures identify the step that failed, and recovery creates neither a second deployment nor a duplicate PR comment.

## Proposed v1 scope

One staging environment per repository, verification off by default, and results visible to the reviewer. Making verification mandatory for merge or ticket completion would be a separate product decision.
