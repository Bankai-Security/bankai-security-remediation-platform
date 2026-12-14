import { useEffect, useRef, useState } from 'react';

/** What Bankai Desktop exposes for the sign-in of the Jenkins it runs on this computer (Desktop 0.2.3 and later). */
export type JenkinsLoginBridge = {
  getJenkinsLogin: () => Promise<{ url: string; username: string; password: string }>;
  copyJenkinsPassword: () => Promise<{ copied: boolean; clearsInSeconds?: number }>;
  openJenkinsInBrowser: () => Promise<{ opened: boolean }>;
};

const SHOW_FOR_MS = 30_000;

/**
 * Address, username and password of Bankai's own Jenkins, so it can also be opened in the user's own browser.
 * The password is fetched only when the user clicks Show, masked again after 30 seconds, and never kept elsewhere;
 * Copy runs inside Desktop, so copying never hands the password to this page.
 */
export default function JenkinsLoginDetails({ bridge, url, username }: { bridge: JenkinsLoginBridge; url: string; username: string }) {
  const [password, setPassword] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  const noteTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => { window.clearTimeout(hideTimer.current); window.clearTimeout(noteTimer.current); }, []);

  const flash = (message: string) => {
    setNote(message);
    window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => setNote(null), 4000);
  };
  const fail = (reason: unknown) => setError(reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : 'Bankai could not read the Jenkins sign-in.');

  const toggle = async () => {
    window.clearTimeout(hideTimer.current);
    if (password !== null) { setPassword(null); return; }
    setError(null);
    try {
      const login = await bridge.getJenkinsLogin();
      setPassword(login.password);
      hideTimer.current = window.setTimeout(() => setPassword(null), SHOW_FOR_MS);
    } catch (reason) { fail(reason); }
  };
  const copyPassword = async () => {
    setError(null);
    try {
      const result = await bridge.copyJenkinsPassword();
      flash(`Password copied · clears from the clipboard in ${result.clearsInSeconds ?? 60} s`);
    } catch (reason) { fail(reason); }
  };
  const copyUsername = async () => {
    try { await navigator.clipboard.writeText(username); flash('Username copied'); }
    catch { flash('Select the username to copy it'); }
  };

  return <div className="jk-login" aria-label="Jenkins sign-in">
    <div className="jk-login-head">
      <strong>Jenkins sign-in</strong>
      <span>Use these to open your Jenkins in any browser on this computer.</span>
    </div>
    <dl className="jk-login-rows">
      <div className="jk-login-row">
        <dt>Address</dt>
        <dd className="jk-mono">{url}</dd>
        <div className="jk-login-actions">
          <button className="jk-button" type="button" onClick={() => void bridge.openJenkinsInBrowser().catch(fail)}>Open in browser</button>
        </div>
      </div>
      <div className="jk-login-row">
        <dt>Username</dt>
        <dd className="jk-mono">{username}</dd>
        <div className="jk-login-actions">
          <button className="jk-button" type="button" onClick={() => void copyUsername()}>Copy</button>
        </div>
      </div>
      <div className="jk-login-row">
        <dt>Password</dt>
        <dd className="jk-mono" data-testid="jenkins-password">{password ?? '••••••••••••'}</dd>
        <div className="jk-login-actions">
          <button className="jk-button" type="button" onClick={() => void toggle()} aria-pressed={password !== null}>{password !== null ? 'Hide' : 'Show'}</button>
          <button className="jk-button" type="button" onClick={() => void copyPassword()}>Copy</button>
        </div>
      </div>
    </dl>
    {note && <p className="jk-login-note" role="status">{note}</p>}
    {error && <p className="jk-login-error" role="alert">{error}</p>}
    <p className="jk-hint">Bankai keeps this password encrypted on this computer. Don&apos;t change it inside Jenkins, or Bankai can no longer sign in.</p>
  </div>;
}
