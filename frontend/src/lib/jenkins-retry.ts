/** CI retry is offered for failed or unconfirmed CI, and for passing CI whose run recorded no image Bankai can deploy. */
export function canRetryJenkinsVerification(ticket: { ciStatus?: string | null; githubPrState?: string | null; pipeline?: { ciRebuildable?: boolean } }): boolean {
  if (ticket.githubPrState !== 'open') return false;
  return ['failed', 'needs_review'].includes(ticket.ciStatus ?? '') || (ticket.ciStatus === 'passed' && ticket.pipeline?.ciRebuildable === true);
}
