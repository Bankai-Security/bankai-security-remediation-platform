import type { ProjectRole } from '../../lib/api';
import FindingsPanel, { type FindingsPanelProps } from './FindingsPanel';
import LiveTestPanel from './LiveTestPanel';

interface Props extends FindingsPanelProps {
  projectId: string | undefined;
  role: ProjectRole | undefined;
  onLiveProblems: (count: number) => void;
}

/** Problems seen by testing the app while it runs: from Bankai's own live test, and from uploaded reports. */
export default function DynamicFindings({ projectId, role, onLiveProblems, ...props }: Props) {
  return (
    <>
      {projectId && <LiveTestPanel key={projectId} projectId={projectId} role={role} onProblems={onLiveProblems} />}
      <FindingsPanel
        {...props}
        kind="dynamic"
        title="From uploaded reports"
        hint="Results of other tools that tested the running app."
        empty={{
          title: 'No uploaded dynamic findings',
          body: 'This does not mean the running app is safe. You can upload a CSV report from Report Intake with DAST in its type column.',
        }}
      />
    </>
  );
}
