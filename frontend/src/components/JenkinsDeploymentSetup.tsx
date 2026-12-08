import { useEffect, useRef, useState } from "react";
import { getJenkinsDeploymentSettings, saveJenkinsDeploymentSettings, recordJenkinsAuditAction } from "../lib/api";
import { isJobNestedUnder } from "../lib/jenkins-job-matching";

type JenkinsJob = { name: string; url: string; color: string; supportsPullRequests?: boolean; isMultibranch?: boolean };
type JenkinsParameter = { name: string; type: string; description: string; defaultValue: string; choices: string[] };
type JenkinsParametersResult = { supported: boolean; reason: string | null; parameters: JenkinsParameter[] };

export default function JenkinsDeploymentSetup({ projectId, jobs }: { projectId: string; jobs: JenkinsJob[] }) {
  const [enabled, setEnabled] = useState(false);
  const [verifyAfterDeploy, setVerifyAfterDeploy] = useState(false);
  const [environment, setEnvironment] = useState("");
  const [jobUrl, setJobUrl] = useState("");
  const [definitions, setDefinitions] = useState<JenkinsParametersResult | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const inspectionId = useRef(0);
  // A Bankai managed multibranch root is a valid selection: the worker resolves
  // the exact remediation branch child before submitting the deployment.
  const deployableJobs = jobs.filter((job) => job.isMultibranch || !job.supportsPullRequests);

  const parameterInspectionUrl = (url: string) => {
    const selected = jobs.find((job) => job.url === url);
    if (!selected?.isMultibranch) return url;
    const children = jobs.filter((job) => !job.isMultibranch && isJobNestedUnder(url, job.url));
    return children.find((job) => !job.supportsPullRequests)?.url ?? children[0]?.url ?? null;
  };

  const inspectJob = async (url: string, persisted?: Record<string, string>) => {
    const requestId = ++inspectionId.current;
    const api = window.bankaiDesktop;
    if (!api || !url) { setDefinitions(null); setValues({}); setBusy(false); setError(null); return; }
    const inspectionUrl = parameterInspectionUrl(url);
    if (!inspectionUrl) {
      setDefinitions(null); setValues({}); setBusy(false);
      setError("Jenkins has not indexed a branch yet. Scan the managed multibranch pipeline, then refresh this page.");
      return;
    }
    setBusy(true); setError(null);
    try {
      const result = await api.getJenkinsJobParameters(inspectionUrl);
      if (requestId !== inspectionId.current) return;
      setDefinitions(result);
      const key = `bankai-cd-parameters:${projectId}:${url}`;
      let saved: Record<string, string> = {};
      try { saved = persisted ?? JSON.parse(localStorage.getItem(key) || "{}"); } catch { /* discard malformed local preference */ }
      const defaults = Object.fromEntries(result.parameters.map((item) => [item.name, item.defaultValue]));
      setValues({ ...defaults, ...Object.fromEntries(Object.entries(saved).filter(([name, value]) => result.parameters.some((p) => p.name === name) && typeof value === "string")) });
    } catch (reason) {
      if (requestId === inspectionId.current) {
        setDefinitions(null); setError(reason instanceof Error ? reason.message : "Could not inspect the deployment job.");
      }
    } finally { if (requestId === inspectionId.current) setBusy(false); }
  };

  useEffect(() => {
    let active = true;
    setSaved(false);
    void getJenkinsDeploymentSettings(projectId).then(({configuration}) => {
      if (!active) return;
      if (configuration) {
        setEnabled(configuration.enabled); setVerifyAfterDeploy(configuration.verificationEnabled);
        setEnvironment(configuration.environment); setJobUrl(configuration.jobUrl); setValues(configuration.parameters);
        setSaved(true);
        void inspectJob(configuration.jobUrl, configuration.parameters);
      } else {
        setError("Review and save deployment settings to make them available across Desktop sessions.");
      }
    }).catch(reason => { if (active) setError(reason instanceof Error ? reason.message : "Could not load saved deployment settings."); });
    setEnabled(localStorage.getItem(`bankai-cd-enabled:${projectId}`) === "true");
    setVerifyAfterDeploy(localStorage.getItem(`bankai-cd-verify:${projectId}`) === "true");
    setEnvironment(localStorage.getItem(`bankai-cd-environment:${projectId}`) || "staging");
    const saved = localStorage.getItem(`bankai-cd-job:${projectId}`) || "";
    if (deployableJobs.some((job) => job.url === saved)) {
      setJobUrl(saved);
      void inspectJob(saved);
    }
  // Job discovery is refreshed on page open; the selected job value is loaded once for this project.
    return () => { active = false; };
  }, [projectId, jobs]);

  const saveConfiguration = async () => {
    if (enabled && !jobUrl) { setError("Choose a Jenkins deployment job or the managed multibranch pipeline before enabling deployment."); return; }
    setBusy(true); setError(null); setSaved(false);
    try {
      await saveJenkinsDeploymentSettings(projectId, {enabled, verificationEnabled: verifyAfterDeploy,
        environment: environment.trim() || "staging", jobUrl, parameters: values});
      setSaved(true);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not save deployment settings."); }
    finally { setBusy(false); }
  };

  const setChoice = (next: boolean) => {
    setEnabled(next);
    localStorage.setItem(`bankai-cd-enabled:${projectId}`, String(next));
    void recordJenkinsAuditAction(projectId, next ? "cd_enabled" : "cd_disabled").catch(() => undefined);
  };
  const selectJob = (url: string) => {
    setJobUrl(url); setDefinitions(null); setValues({});
    localStorage.setItem(`bankai-cd-job:${projectId}`, url);
    if (url) void recordJenkinsAuditAction(projectId, "cd_job_selected").catch(() => undefined);
    void inspectJob(url);
  };
  const updateParameter = (name: string, value: string) => {
    const next = { ...values, [name]: value };
    setValues(next);
    if (jobUrl) localStorage.setItem(`bankai-cd-parameters:${projectId}:${jobUrl}`, JSON.stringify(next));
  };

  return (
    <section className="jenkinsfile-setup jenkins-deployment-setup" aria-label="Optional Jenkins deployment">
      <div className="jenkinsfile-setup-heading"><div><span className="jenkinsfile-setup-eyebrow">Optional CD</span><h2>Deployment job</h2></div></div>
      <p className="jenkins-download-note">Choose a deployment job or the Bankai managed multibranch pipeline. Bankai resolves the remediation branch child and starts it only after CI passes, passing the exact commit and immutable artifact. The branch Jenkinsfile must declare Bankai deployment parameters and deploy that artifact. Keep Bankai Desktop open.</p>
      <label className="jenkins-deployment-enable"><input type="checkbox" checked={enabled} onChange={(event) => setChoice(event.target.checked)} /> Enable automatic deployment after passing checks</label>
      {enabled && <div className="jenkins-deployment-options">
        <label className="jenkins-deployment-enable"><input type="checkbox" checked={verifyAfterDeploy} onChange={(event) => {
          setVerifyAfterDeploy(event.target.checked);
          localStorage.setItem(`bankai-cd-verify:${projectId}`, String(event.target.checked));
        }} /> Verify the deployed version and health</label>
        {verifyAfterDeploy && <div className="jenkins-deployment-field"><label htmlFor="jenkins-cd-environment">Environment name</label><input id="jenkins-cd-environment" value={environment} maxLength={100} onChange={(event) => {
          setEnvironment(event.target.value);
          localStorage.setItem(`bankai-cd-environment:${projectId}`, event.target.value);
        }} /><p className="jenkins-download-note">After rollout, the Jenkins job must archive <code>bankai-verification.json</code> at the build root. Include <code>environment</code> (this exact name), <code>observedCommitSha</code> (the 40-character commit actually serving traffic), <code>deploymentOutcome</code> (<code>passed</code> or <code>failed</code>), and a non-empty <code>checks</code> array of named checks with boolean <code>passed</code> values. Bankai Desktop waits up to one minute for Jenkins to publish the report.</p></div>}
        <div className="jenkins-deployment-field"><label htmlFor="jenkins-deployment-job">Deployment job</label>
        <select id="jenkins-deployment-job" value={jobUrl} onChange={(event) => selectJob(event.target.value)} disabled={!deployableJobs.length || busy}>
          <option value="">{deployableJobs.length ? "Choose an existing Jenkins job" : "No deployment jobs found"}</option>
          {deployableJobs.map((job) => <option key={job.url} value={job.url}>{job.name}</option>)}
        </select></div>
        {busy && <p className="jenkins-download-note">Checking the job’s parameters…</p>}
        {definitions?.supported && ["BANKAI_COMMIT_SHA", "BANKAI_ARTIFACT_URI", "BANKAI_ARTIFACT_DIGEST", "BANKAI_RUN_ID", "BANKAI_ENVIRONMENT"].filter((name) => !definitions.parameters.some((parameter) => parameter.name === name)).length > 0 && <p className="jenkins-browser-error" role="alert">The deployment branch Jenkinsfile must declare these string parameters before Bankai can use it: {["BANKAI_COMMIT_SHA", "BANKAI_ARTIFACT_URI", "BANKAI_ARTIFACT_DIGEST", "BANKAI_RUN_ID", "BANKAI_ENVIRONMENT"].filter((name) => !definitions.parameters.some((parameter) => parameter.name === name)).join(", ")}.</p>}
        {definitions?.supported && definitions.parameters.length === 0 && <p className="jenkins-download-note">No parameters are required. The deployment destination and credentials remain configured in Jenkins.</p>}
        {definitions?.supported && definitions.parameters.filter((parameter) => parameter.name !== "BANKAI_COMMIT_SHA").map((parameter) => (
          <div className="jenkins-deployment-parameter" key={parameter.name}>
            <label htmlFor={`jenkins-cd-param-${parameter.name}`}>{parameter.name}{parameter.defaultValue ? <span> · default: {parameter.defaultValue}</span> : null}</label>
            {parameter.description && <span className="jenkins-deployment-param-help">{parameter.description}</span>}
            {parameter.choices.length > 0 ? (
              <select id={`jenkins-cd-param-${parameter.name}`} value={values[parameter.name] ?? ""} onChange={(event) => updateParameter(parameter.name, event.target.value)}>
                {!values[parameter.name] && <option value="">Choose a value</option>}
                {parameter.choices.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
              </select>
            ) : <input id={`jenkins-cd-param-${parameter.name}`} value={values[parameter.name] ?? ""} onChange={(event) => updateParameter(parameter.name, event.target.value)} maxLength={2000} />}
          </div>
        ))}
        {definitions && !definitions.supported && <p className="jenkins-browser-error" role="alert">{definitions.reason}</p>}
        {error && <p className="jenkins-browser-error" role="alert">{error}</p>}
        {definitions?.supported && ["BANKAI_COMMIT_SHA", "BANKAI_ARTIFACT_URI", "BANKAI_ARTIFACT_DIGEST", "BANKAI_RUN_ID", "BANKAI_ENVIRONMENT"].every((name) => definitions.parameters.some((parameter) => parameter.name === name)) && <p className="jenkins-download-note">Bankai supplies the exact PR commit, immutable artifact digest, execution ID, and environment. The Jenkinsfile must deploy the supplied artifact and archive <code>bankai-verification.json</code> when verification is enabled.</p>}
        {enabled && <p className="jenkins-download-note">CI must archive <code>bankai-artifact.json</code> with the exact commit SHA and immutable OCI image digest/URI. A source-only build such as Maven tests does not create a deployable artifact; Jenkins must build and publish the image before CD can start.</p>}
        {enabled && !jobUrl && <p className="jenkins-download-note">CD is not configured yet. Select a deployment job to enable it.</p>}
        {enabled && jobUrl && definitions?.supported && <p className="jenkins-download-note">Save these settings for all Desktop sessions. Store deployment credentials in Jenkins.</p>}
      </div>}
      <div className="jenkins-deployment-actions">
        <button type="button" className="ws-btn ws-btn-secondary" disabled={busy} onClick={() => void saveConfiguration()}>{busy ? "Saving…" : "Save deployment settings"}</button>
        {saved && <p className="jenkins-browser-status" role="status">Deployment settings saved to this project.</p>}
      </div>
      {!enabled && error && <p className="jenkins-browser-error" role="alert">{error}</p>}
    </section>
  );
}
