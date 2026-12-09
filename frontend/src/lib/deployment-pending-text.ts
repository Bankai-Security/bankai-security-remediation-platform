/** Text for a configured deployment that has not started. The Desktop only picks up runs in the ci_passed state. */
export function deploymentPendingText(ciStatus: string | null | undefined, verificationState: string | undefined): string {
  if (ciStatus !== 'passed') return 'Deployment waiting for CI';
  return verificationState === undefined || verificationState === 'ci_passed'
    ? 'Deployment pending - waiting for Bankai Desktop' : 'Deployment not started';
}
