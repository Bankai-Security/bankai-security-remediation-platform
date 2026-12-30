import FindingsPanel, { type FindingsPanelProps } from './FindingsPanel';

/** Problems found by reading the repository, without running it. */
export default function StaticFindings(props: FindingsPanelProps) {
  return (
    <FindingsPanel
      {...props}
      kind="static"
      title="Found in the code"
      hint="From reading the repository: source code, dependencies, secrets and configuration."
      empty={{ title: 'No static findings yet', body: 'Scan the repository or upload a report from Report Intake to fill this list.' }}
    />
  );
}
