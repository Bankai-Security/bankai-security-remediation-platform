import { useEffect, useState } from "react";
import { getGithubConnection, getJenkinsDeploymentSettings, saveJenkinsDeploymentSettings } from "../lib/api";

type DeploymentStatus = { enabled: boolean; verificationEnabled: boolean };

export default function JenkinsDeploymentSetup({ projectId, onStatusChange }: { projectId: string; jobs?: unknown[]; onStatusChange?: (status: DeploymentStatus) => void }) {
  const [enabled, setEnabled] = useState(false);
  const [environment, setEnvironment] = useState("staging");
  const [containerPort, setContainerPort] = useState("8080");
  const [executor, setExecutor] = useState("");
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError("");
    setMessage("");
    void getJenkinsDeploymentSettings(projectId).then(({configuration}) => {
      if (!active) return;
      setEnabled(configuration?.enabled ?? false);
      setEnvironment(configuration?.environment || "staging");
      setContainerPort(String(configuration?.containerPort ?? 8080));
      setExecutor(configuration?.jobUrl || "");
      onStatusChange?.({enabled: configuration?.enabled === true, verificationEnabled: configuration?.verificationEnabled === true});
    }).catch(reason => { if (active) setError(String(reason)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [projectId, onStatusChange]);

  const save = async () => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      let jobUrl = executor;
      const parsedPort = Number(containerPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) throw new Error("Enter a valid application port between 1 and 65535.");
      if (enabled) {
        const desktop = window.bankaiDesktop;
        const {repo} = await getGithubConnection(projectId);
        if (!desktop || !repo) throw new Error("Connect Jenkins in Bankai Desktop and link the repository before enabling deployment.");
        const job = await desktop.ensureVerificationExecutor(repo, environment.trim());
        jobUrl = job.url;
        setExecutor(jobUrl);
      }
      const saved = await saveJenkinsDeploymentSettings(projectId, {enabled, verificationEnabled: enabled, environment: environment.trim(), jobUrl, containerPort: parsedPort, parameters: {}});
      onStatusChange?.({enabled: saved.configuration.enabled, verificationEnabled: saved.configuration.verificationEnabled});
      setMessage(enabled ? "Verification executor saved." : "Automatic deployment disabled.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not configure the verification executor.");
    } finally { setBusy(false); }
  };

  return <section className="jenkinsfile-setup jenkins-deployment-setup" aria-label="Deployment verification">
    <h2>Deployment verification</h2>
    <label className="jenkins-deployment-enable"><input type="checkbox" checked={enabled} disabled={busy} onChange={e => setEnabled(e.target.checked)} /><span>Deploy passing remediation builds to an isolated verification environment</span></label>
    {enabled && <div className="jenkins-deployment-field">
      <label htmlFor="bankai-verification-environment">Verification environment</label>
      <input id="bankai-verification-environment" value={environment} maxLength={40} disabled={busy} onChange={e => setEnvironment(e.target.value)} />
      <label htmlFor="bankai-verification-port">Application container port</label>
      <input id="bankai-verification-port" type="number" min={1} max={65535} value={containerPort} disabled={busy} onChange={e => setContainerPort(e.target.value)} />
      <p>Bankai installs a temporary Kubernetes cluster on its trusted Jenkins agent for each run, deploys the exact CI image, verifies it over a private HTTP port-forward, then removes the cluster. Expose the full commit at <code>/version</code>, readiness as <code>ready</code> at <code>/ready</code>, and smoke response <code>ok</code> at <code>/smoke</code>.</p>
      {executor && <p>Configured executor <code>{executor}</code></p>}
    </div>}
    <div className="jenkins-deployment-actions">
      <button className="jenkins-download-cta" type="button" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save deployment settings"}</button>
    </div>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
