import { useState } from 'react';
import { ApiError, exportSarif } from '../../lib/api';
import FindingsPanel, { type FindingsPanelProps } from './FindingsPanel';

/** Problems found by reading the repository, without running it. */
export default function StaticFindings({ projectId, ...props }: FindingsPanelProps & { projectId: string | undefined }) {
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const download = async () => {
    if (!projectId) return;
    setExporting(true);
    setError(null);
    try {
      const report = await exportSarif(projectId);
      const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/sarif+json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'bankai-findings.sarif';
      link.click();
      // The browser reads the address after the click returns.
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : 'Could not export the findings. Please try again.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <>
      {error && <p className="triage-panel-hint" role="alert" style={{ color: 'var(--color-error)' }}>{error}</p>}
      <FindingsPanel
        {...props}
        kind="static"
        title="Found in the code"
        hint="From reading the repository: source code, dependencies, secrets and configuration."
        empty={{ title: 'No static findings yet', body: 'Scan the repository or upload a report from Report Intake to fill this list.' }}
        action={projectId && (
          <button type="button" className="ws-btn ws-btn-secondary" disabled={exporting} onClick={() => void download()} title="Open findings from Bankai's own scans, for other security tools. Uploaded findings are not included.">
            {exporting ? 'Exporting…' : 'Export SARIF'}
          </button>
        )}
      />
    </>
  );
}
