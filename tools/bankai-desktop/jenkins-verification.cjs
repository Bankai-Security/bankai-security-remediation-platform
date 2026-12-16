function deploymentReportUrl(jobUrl, buildUrl) {
  const job = new URL(jobUrl);
  const build = new URL(buildUrl);
  const root = job.pathname.replace(/\/+$/, '');
  if (job.origin !== build.origin || build.username || build.password || build.search || build.hash
    || !build.pathname.startsWith(`${root}/`) || !/^\/[1-9]\d*\/?$/.test(build.pathname.slice(root.length))) throw new Error('The Jenkins deployment build is outside the pinned job.');
  return new URL('artifact/bankai-verification.json', build.toString().replace(/\/+$/, '') + '/').toString();
}

function parseVerificationReport(text, expectedSha, expectedEnvironment) {
  if (typeof text !== 'string' || text.length > 65536) throw new Error('The Jenkins verification report is missing or too large.');
  const report = JSON.parse(text);
  if (report.partial === true) throw new Error("Jenkins archived a partial verification report. Verification did not complete.");
  if (typeof report.bankaiRunId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(report.bankaiRunId)
    || report.expectedCommitSha?.toLowerCase() !== expectedSha.toLowerCase()
    || typeof report.expectedArtifactDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(report.expectedArtifactDigest)
    || typeof report.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(report.repository)
    || !Number.isSafeInteger(report.pullRequest) || report.pullRequest < 1 || typeof report.jenkinsBuildUrl !== 'string') {
    throw new Error('The Jenkins verification report is missing trusted run, artifact, or repository provenance.');
  }
  if (typeof report.environment !== 'string' || report.environment.toLowerCase() !== expectedEnvironment.toLowerCase()) throw new Error('The Jenkins verification report names a different environment.');
  if (!['passed', 'failed'].includes(report.deploymentOutcome)) throw new Error('Jenkins reported an invalid deployment verification outcome.');
  if (report.deploymentOutcome === 'passed' && (report.rolloutCommitSha ?? report.observedCommitSha)?.toLowerCase() !== expectedSha.toLowerCase()) throw new Error('The deployed environment is serving a different commit than the remediation PR.');
  if (!Array.isArray(report.checks) || report.checks.length === 0 || report.checks.some((check) => typeof check?.name !== 'string' || !check.name.trim() || typeof check.passed !== 'boolean')) throw new Error('The Jenkins verification report contains incomplete health check results.');
  if (report.deploymentCompletedAt != null && (typeof report.deploymentCompletedAt !== 'string' || Number.isNaN(Date.parse(report.deploymentCompletedAt)))) throw new Error('The Jenkins verification report has an invalid completion time.');
  return report;
}

module.exports = { deploymentReportUrl, parseVerificationReport };
