import { useEffect, useState } from "react";
import { getGithubConnection, getJenkinsCheckoutSetup, getJenkinsDeploymentSettings, saveJenkinsDeploymentSettings } from "../lib/api";

type SavedSettings = { enabled: boolean; environment: string; containerPort: number; jobUrl: string };

export default function JenkinsDeploymentSetup({ projectId, onSavedChange }: { projectId: string; onSavedChange?: (enabled: boolean | null) => void }) {
  const [enabled, setEnabled] = useState(false);
  const [environment, setEnvironment] = useState("staging");
  const [containerPort, setContainerPort] = useState("8080");
  const [executor, setExecutor] = useState("");
  const [localController, setLocalController] = useState(false);
  const [imageBuildProblem, setImageBuildProblem] = useState("");
  const [savedSettings, setSavedSettings] = useState<SavedSettings | null>(null);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void window.bankaiDesktop?.getJenkinsConnection().then(connection => {
      if (!active || !connection.url) return;
      try {
        const hostname = new URL(connection.url).hostname.toLowerCase();
        setLocalController(hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1");
      } catch { setLocalController(false); }
    }).catch(() => undefined);
    setBusy(true);
    setError("");
    setMessage("");
    setSavedSettings(null);
    void getJenkinsDeploymentSettings(projectId).then(({configuration}) => {
      if (!active) return;
      const settings = {
        enabled: configuration?.enabled === true,
        environment: configuration?.environment || "staging",
        containerPort: configuration?.containerPort ?? 8080,
        jobUrl: configuration?.jobUrl || "",
      };
      setEnabled(settings.enabled);
      setEnvironment(settings.environment);
      setContainerPort(String(settings.containerPort));
      setExecutor(settings.jobUrl);
      setSavedSettings(settings);
    }).catch(reason => { if (active) setError(reason instanceof Error ? reason.message : "Could not load deployment settings."); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [projectId]);

  useEffect(() => {
    if (!enabled) { setImageBuildProblem(""); return; }
    let active = true;
    // Deployment deploys the image CI publishes; say so here instead of letting tickets stall after CI passes.
    void getJenkinsCheckoutSetup(projectId).then(setup => {
      if (active) setImageBuildProblem(setup.imageBuildReady === false ? setup.imageBuildMessage ?? "" : "");
    }).catch(() => undefined);
    return () => { active = false; };
  }, [projectId, enabled]);

  const parsedPort = Number(containerPort);
  const currentSettings = {enabled, environment: environment.trim(), containerPort: parsedPort, jobUrl: executor};
  const isDirty = savedSettings !== null && (savedSettings.enabled !== currentSettings.enabled
    || savedSettings.environment !== currentSettings.environment || savedSettings.containerPort !== currentSettings.containerPort);
  const statusText = busy ? savedSettings ? "Saving…" : "Loading…"
    : savedSettings === null ? "Unavailable" : isDirty ? "Unsaved changes" : enabled ? "Enabled" : "Off";
  const statusIsEnabled = savedSettings?.enabled === true && !isDirty;
  useEffect(() => { onSavedChange?.(savedSettings ? savedSettings.enabled : null); }, [savedSettings, onSavedChange]);

  const save = async () => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const validPort = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535;
      if (enabled && !validPort) throw new Error("Enter a valid application port between 1 and 65535.");
      const portToSave = validPort ? parsedPort : savedSettings?.containerPort ?? 8080;
      let jobUrl = executor;
      if (enabled) {
        const desktop = window.bankaiDesktop;
        const {repo} = await getGithubConnection(projectId);
        if (!desktop || !repo) throw new Error("Connect Jenkins in Bankai Desktop and link the repository before enabling deployment.");
        const job = await desktop.ensureVerificationExecutor(repo, environment.trim());
        jobUrl = job.url;
        setExecutor(jobUrl);
      }
      const saved = await saveJenkinsDeploymentSettings(projectId, {
        enabled, verificationEnabled: enabled, environment: environment.trim(), jobUrl,
        containerPort: portToSave, parameters: {},
      });
      const nextSettings = {
        enabled: saved.configuration.enabled,
        environment: saved.configuration.environment,
        containerPort: saved.configuration.containerPort ?? parsedPort,
        jobUrl: saved.configuration.jobUrl,
      };
      setEnabled(nextSettings.enabled);
      setEnvironment(nextSettings.environment);
      setContainerPort(String(nextSettings.containerPort));
      setExecutor(nextSettings.jobUrl);
      setSavedSettings(nextSettings);
      setMessage(enabled ? "Deployment verification settings saved." : "Automatic deployment is off.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not configure deployment verification.");
    } finally { setBusy(false); }
  };

  return <section className="jk-section jenkins-deployment-setup" aria-label="Deployment verification" aria-busy={busy}>
    <div className="jk-section-head">
      <span className="jk-step" aria-hidden="true">3</span>
      <div>
        <h2>Deployment verification</h2>
        <p>Deploy passing remediation builds to a temporary, isolated environment.</p>
      </div>
      <span className={`jk-badge jk-badge--${statusIsEnabled ? "done" : "optional"}`} role="status"><span className="jk-badge-dot" aria-hidden="true" />{statusText}</span>
    </div>

    <label className="jenkins-deployment-enable">
      <input type="checkbox" checked={enabled} disabled={busy} onChange={event => { setEnabled(event.target.checked); setMessage(""); }} />
      <span><strong>Run deployment verification automatically</strong><small>After CI passes, Bankai deploys the exact artifact and checks the live service.</small></span>
    </label>

    {enabled && <div className="jenkins-deployment-fields">
      <label className="jenkins-deployment-field" htmlFor="bankai-verification-environment">
        <span>Environment name</span>
        <input id="bankai-verification-environment" value={environment} maxLength={40} disabled={busy}
          onChange={event => { setEnvironment(event.target.value); setMessage(""); }} />
        <small>Use a non-production name, such as <code>staging</code>.</small>
      </label>
      <label className="jenkins-deployment-field" htmlFor="bankai-verification-port">
        <span>Application container port</span>
        <input id="bankai-verification-port" type="number" min={1} max={65535} value={containerPort} disabled={busy}
          onChange={event => { setContainerPort(event.target.value); setMessage(""); }} />
        <small>Defaults to <code>8080</code>.</small>
      </label>
      <div className="jenkins-deployment-requirements">
        <strong>Application checks</strong>
        <span>Serve HTTP on this port. <code>/version</code> must return the full commit SHA, <code>/ready</code> must return <code>ready</code>, and <code>/smoke</code> must return <code>ok</code>.</span>
        <span>On Bankai-managed Jenkins, Bankai automatically starts a single-use trusted Docker worker when the run is queued. That worker creates the temporary Kubernetes cluster and is removed after verification; users do not install Kubernetes or add Jenkins nodes.</span>
        {localController
          ? <span>This project is connected to local Jenkins. When you connect, Bankai Desktop starts the verification agent and the CI agent in Docker on this computer, so keep Docker running. Bankai will not run verification on the Jenkins controller.</span>
          : <span>Self-hosted Jenkins must provide a trusted-docker cloud capable of provisioning isolated workers. Bankai will not run this verification on the Jenkins controller or its built-in node.</span>}
      </div>
      {imageBuildProblem && <p className="jenkins-deployment-error" role="alert">{imageBuildProblem}</p>}
      {executor && <p className="jenkins-deployment-executor">Managed executor <code>{executor}</code></p>}
    </div>}

    <div className="jenkins-deployment-actions">
      <button className="jenkins-download-cta" type="button" disabled={busy} onClick={() => void save()}>
        {busy ? savedSettings ? "Saving…" : "Loading…" : "Save settings"}
      </button>
      {message && <p className="jenkins-deployment-message" role="status">{message}</p>}
      {error && <p className="jenkins-deployment-error" role="alert">{error}</p>}
    </div>
  </section>;
}
