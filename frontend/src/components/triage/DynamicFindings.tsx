import FindingsPanel, { type FindingsPanelProps } from './FindingsPanel';

/** Problems seen by testing the app while it runs. */
export default function DynamicFindings(props: FindingsPanelProps) {
  return (
    <FindingsPanel
      {...props}
      kind="dynamic"
      title="Found in the running app"
      hint="From testing the app while it runs, by sending it requests."
      empty={{
        title: 'No dynamic findings',
        body: 'This does not mean the running app is safe. Bankai does not test running apps yet. You can upload a CSV report from Report Intake with DAST in its type column.',
      }}
    />
  );
}
