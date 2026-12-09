/** Text for a configured deployment that has not started. The Desktop only picks up runs in the ci_passed state. */
export function deploymentPendingText(ciStatus: string | null | undefined, verificationState: string | undefined): string {
  if (ciStatus !== 'passed') return 'Deployment waiting for CI';
  return verificationState === undefined || verificationState === 'ci_passed'
    ? 'Deployment pending - waiting for Bankai Desktop' : 'Deployment not started';
}

/** Words after "Verification" on the deployment line. No recorded result means pending while the run is deployed or verifying. */
export function verificationStatusLabel(status: string | null | undefined, verificationState: string | undefined): string {
  if (status === 'passed' || status === 'failed' || status === 'queued' || status === 'running') return status;
  if (status === 'needs_review') return 'needs review';
  return verificationState === 'deployed' || verificationState === 'verifying' ? 'pending' : 'not configured';
}
