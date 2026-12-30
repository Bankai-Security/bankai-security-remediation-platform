import { useGithubAccountStatus, useProjectGithubStatus } from "../../lib/use-connection-status";
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import GithubIcon from '../../components/GithubIcon';
import JiraIcon from '../../components/JiraIcon';
import RepoPicker from '../../components/RepoPicker';
import WorkspaceBreadcrumb from '../../components/WorkspaceBreadcrumb';
import RepositoryProfile from '../../components/RepositoryProfile';
import VerificationSetup from '../../components/VerificationSetup';
import {
  ApiError,
  connectGithub,
  connectGithubFromAccount,
  connectJira,
  deleteProject,
  disconnectGithub,
  disconnectJira,
  getJiraConnection,
  getJiraOAuthProjects,
  openOAuthUrl,
  getJiraOAuthSites,
  getScan,
  inviteMember,
  listMembers,
  removeMember,
  revokeInvite,
  scanGithubRepo,
  selectJiraOAuthProject,
  startJiraOAuth,
  updateMemberRole,
  listTeams,
  updateProjectSettings,
  updateSlaPolicy,
  type GithubUserRepo,
  type JiraConnection,
  type JiraOAuthProject,
  type JiraOAuthSite,
  type MemberRole,
  type PendingProjectInvite,
  type ProjectMember,
  type Scan,
  type SlaPolicyDays,
  type TeamSummary,
} from '../../lib/api';
import { getAvatarStyle, getDisplayName, getInitials, useCurrentUser } from '../../lib/auth-context';
import { canManageProject } from '../../lib/roles';
import { useOrgs } from '../../lib/org-context';
import { useProject } from '../../lib/project-context';
import '../NewProject.css'; // chip classes (new-project-chip*) for the teams multi-select
import './Settings.css';

const SLA_TIERS: { key: keyof SlaPolicyDays; label: string; badgeClass: string }[] = [
  { key: 'critical', label: 'Critical', badgeClass: 'ws-badge--critical' },
  { key: 'high', label: 'High', badgeClass: 'ws-badge--high' },
  { key: 'medium', label: 'Medium', badgeClass: 'ws-badge--medium' },
  { key: 'low', label: 'Low', badgeClass: 'ws-badge--low' },
];

const NOTIF_DEFS = [
  { key: 'slaBreach', title: 'SLA breach alerts', desc: 'Notify me the moment a CVIT crosses its SLA deadline.', on: true },
  { key: 'newTicket', title: 'New ticket created', desc: 'Notify me when Bankai opens a Jira ticket from a new delta row.', on: true },
  { key: 'weeklyDigest', title: 'Weekly digest', desc: 'A Monday summary of triage results and open SLA risk.', on: true },
  { key: 'slackMirror', title: 'Mirror to Slack', desc: 'Send the same alerts to #sec-remediation.', on: false },
];

const ROLE_STYLE: Record<MemberRole, { border: string; color: string; access: string }> = {
  owner: { border: 'var(--color-blue-border)', color: 'var(--color-blue-text)', access: 'Full access' },
  admin: { border: 'var(--color-blue-border)', color: 'var(--color-blue-text)', access: 'Full access' },
  editor: { border: 'var(--color-green-text)', color: 'var(--color-green-text)', access: 'Triage + tickets' },
  viewer: { border: 'var(--color-border-strong)', color: 'var(--color-text-subtle)', access: 'Read only' },
};

const AVATAR_COLORS = ['#22C55E', '#2563EB', '#7C3AED', '#EA580C', '#DB2777', '#0D9488', '#CA8A04'];

function initialsFrom(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
}

function inviteLink(token: string): string {
  return `${window.location.origin}/invites/${token}`;
}

function formatConnectedAt(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export default function Settings() {
  const { project, refresh: refreshProject } = useProject();
  const { orgs, selectedOrgId } = useOrgs();
  const { user } = useCurrentUser();
  const navigate = useNavigate();
  const [notifs, setNotifs] = useState<Record<string, boolean>>(
    Object.fromEntries(NOTIF_DEFS.map((d) => [d.key, d.on]))
  );

  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [members, setMembers] = useState<ProjectMember[] | null>(null);
  const [invites, setInvites] = useState<PendingProjectInvite[] | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [memberActionBusy, setMemberActionBusy] = useState<string | null>(null);
  const [showInviteForm, setShowInviteForm] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<Exclude<MemberRole, 'owner'>>('editor');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [generatedInviteUrl, setGeneratedInviteUrl] = useState<string | null>(null);

  const [editingSla, setEditingSla] = useState(false);
  const [slaDraft, setSlaDraft] = useState<SlaPolicyDays | null>(null);
  const [slaSaving, setSlaSaving] = useState(false);
  const [slaError, setSlaError] = useState<string | null>(null);

  const [editingTeam, setEditingTeam] = useState(false);
  const [orgDraftId, setOrgDraftId] = useState('');
  const [teamDraftIds, setTeamDraftIds] = useState<string[]>([]);
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [teamsLoading, setTeamsLoading] = useState(false);
  const [teamSaving, setTeamSaving] = useState(false);
  const [teamError, setTeamError] = useState<string | null>(null);

  const [jira, setJira] = useState<JiraConnection | null>(null);
  const [jiraLoading, setJiraLoading] = useState(false);
  const [jiraError, setJiraError] = useState<string | null>(null);
  const [jiraConnectNote, setJiraConnectNote] = useState<string | null>(null);
  const [jiraFieldErrors, setJiraFieldErrors] = useState<Record<string, string>>({});
  const [site, setSite] = useState('');
  const [email, setEmail] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [projectKey, setProjectKey] = useState('');
  const [manualJiraFallback, setManualJiraFallback] = useState(false);
  const [jiraOAuthBusy, setJiraOAuthBusy] = useState(false);
  const [jiraOAuthSites, setJiraOAuthSites] = useState<JiraOAuthSite[]>([]);
  const [jiraOAuthProjects, setJiraOAuthProjects] = useState<JiraOAuthProject[]>([]);
  const [jiraOAuthCloudId, setJiraOAuthCloudId] = useState('');
  const [jiraOAuthProjectKey, setJiraOAuthProjectKey] = useState('');
  const [jiraOAuthError, setJiraOAuthError] = useState<string | null>(null);

  const projectStatus = useProjectGithubStatus(project?.id);
  const {value: github, set: setGithub} = projectStatus;
  const [githubLoading, setGithubLoading] = useState(false);
  const [githubError, setGithubError] = useState<string | null>(null);
  const [githubFieldErrors, setGithubFieldErrors] = useState<Record<string, string>>({});
  const [repo, setRepo] = useState('');
  const [token, setToken] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [justConnectedWebhookSecret, setJustConnectedWebhookSecret] = useState<string | null>(null);

  const [scan, setScan] = useState<Scan | null>(null);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  // Read-only here — connecting/disconnecting the account-level GitHub
  // OAuth grant lives in AccountSettings.tsx (it's a per-user setting, not
  // a per-project one). This project's GitHub card only needs to know
  // whether one exists, to decide whether to default to the repo picker.
  const accountStatus = useGithubAccountStatus();
  const githubAccount = accountStatus.value;
  const [useManualPat, setUseManualPat] = useState(false);
  const [pickerBaseBranch, setPickerBaseBranch] = useState('');
  const [pickerBusy, setPickerBusy] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);

  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    getJiraConnection(project.id)
      .then((conn) => {
        if (cancelled) return;
        setJira(conn);
        if (new URLSearchParams(window.location.search).get('jiraOAuth') === 'error') {
          setJiraOAuthError('Atlassian authorization did not complete. Check the Jira app callback and permissions, then try again.');
          window.history.replaceState({}, '', window.location.pathname);
        }
        if ((conn.oauthAuthorized || conn.accountOAuthAvailable) && !conn.connected) {
          getJiraOAuthSites(project.id).then(({ sites }) => {
            if (!cancelled) setJiraOAuthSites(sites);
          }).catch((err) => {
            if (!cancelled) setJiraOAuthError(err instanceof ApiError ? err.message : 'Could not load your Jira sites. Reconnect Atlassian to continue.');
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [project?.id]);

  const handleStartJiraOAuth = async () => {
    if (!project) return;
    setJiraOAuthBusy(true);
    setJiraOAuthError(null);
    try {
      const { authorizationUrl } = await startJiraOAuth(project.id);
      await openOAuthUrl(authorizationUrl);
    } catch (err) {
      setJiraOAuthError(err instanceof ApiError ? err.message : 'Could not start Atlassian authorization.');
      setJiraOAuthBusy(false);
    }
  };

  const handleJiraOAuthSite = async (cloudId: string) => {
    if (!project) return;
    setJiraOAuthCloudId(cloudId);
    setJiraOAuthProjectKey('');
    setJiraOAuthProjects([]);
    if (!cloudId) return;
    setJiraOAuthBusy(true);
    setJiraOAuthError(null);
    try {
      const { projects: available } = await getJiraOAuthProjects(project.id, cloudId);
      setJiraOAuthProjects(available);
    } catch (err) {
      setJiraOAuthError(err instanceof ApiError ? err.message : 'Could not load Jira projects for this site.');
    } finally { setJiraOAuthBusy(false); }
  };

  const handleSelectJiraOAuthProject = async () => {
    if (!project || !jiraOAuthCloudId || !jiraOAuthProjectKey) return;
    setJiraOAuthBusy(true);
    setJiraOAuthError(null);
    try {
      const conn = await selectJiraOAuthProject(project.id, { cloudId: jiraOAuthCloudId, projectKey: jiraOAuthProjectKey });
      setJira(conn);
      refreshProject();
      setJiraConnectNote('Jira is connected through Atlassian authorization. Ticket links will sync with the selected site and project.');
    } catch (err) {
      setJiraOAuthError(err instanceof ApiError ? err.message : 'Could not connect the selected Jira project.');
    } finally { setJiraOAuthBusy(false); }
  };

  const handlePickRepo = async (picked: GithubUserRepo) => {
    if (!project) return;
    setPickerError(null);
    setPickerBusy(true);
    try {
      const conn = await connectGithubFromAccount(project.id, {
        repo: picked.fullName,
        baseBranch: pickerBaseBranch || undefined,
      });
      setGithub(conn);
      setJustConnectedWebhookSecret(conn.webhookSecret ?? null);
      setPickerBaseBranch('');
    } catch (err) {
      setPickerError(err instanceof ApiError ? err.message : 'Could not connect this repository. Please try again.');
    } finally {
      setPickerBusy(false);
    }
  };

  const loadMembers = () => {
    if (!project) return;
    listMembers(project.id)
      .then(({ members: fetchedMembers, invites: fetchedInvites }) => {
        setMembers(fetchedMembers);
        setInvites(fetchedInvites);
      })
      .catch(() => setMembersError('Could not load team members.'));
  };

  useEffect(() => {
    loadMembers();
  }, [project?.id]);

  const handleInvite = async (e: FormEvent) => {
    e.preventDefault();
    if (!project) return;
    setInviteBusy(true);
    setInviteError(null);
    try {
      const { inviteUrl } = await inviteMember(project.id, { email: inviteEmail, role: inviteRole });
      loadMembers();
      setGeneratedInviteUrl(inviteUrl);
      setInviteEmail('');
    } catch (err) {
      setInviteError(err instanceof ApiError ? (err.fieldErrors?.[0]?.message ?? err.message) : 'Could not create this invite.');
    } finally {
      setInviteBusy(false);
    }
  };

  const handleRoleChange = async (memberId: string, role: Exclude<MemberRole, 'owner'>) => {
    if (!project) return;
    setMemberActionBusy(memberId);
    try {
      await updateMemberRole(project.id, memberId, role);
      loadMembers();
    } finally {
      setMemberActionBusy(null);
    }
  };

  const handleRemoveMember = async (memberId: string) => {
    if (!project) return;
    setMemberActionBusy(memberId);
    try {
      await removeMember(project.id, memberId);
      loadMembers();
    } finally {
      setMemberActionBusy(null);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    if (!project) return;
    setMemberActionBusy(inviteId);
    try {
      await revokeInvite(project.id, inviteId);
      loadMembers();
    } finally {
      setMemberActionBusy(null);
    }
  };

  const handleConnect = async (e: FormEvent) => {
    e.preventDefault();
    if (!project) return;
    setJiraError(null);
    setJiraFieldErrors({});
    setJiraConnectNote(null);
    setJiraLoading(true);
    try {
      const conn = await connectJira(project.id, { site, email, apiToken, projectKey: projectKey.toUpperCase() });
      setJira(conn);
      refreshProject();
      const notes = [
        conn.reconciled > 0 && `Linked ${conn.reconciled} ticket(s) to existing Jira issue(s) already in this project.`,
        conn.imported > 0 && `Imported ${conn.imported} finding(s)/ticket(s) from other Jira issue(s) using this connection.`,
      ].filter(Boolean);
      if (notes.length > 0) {
        setJiraConnectNote(notes.join(' '));
      }
      setSite('');
      setEmail('');
      setApiToken('');
      setProjectKey('');
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors?.length) {
        setJiraFieldErrors(Object.fromEntries(err.fieldErrors.map((f) => [f.path, f.message])));
      } else if (err instanceof ApiError) {
        setJiraError(err.message);
      } else {
        setJiraError('Something went wrong. Please try again.');
      }
    } finally {
      setJiraLoading(false);
    }
  };

  const handleDisconnect = async () => {
    if (!project) return;
    setJiraLoading(true);
    try {
      const conn = await disconnectJira(project.id);
      setJira(conn);
      refreshProject();
    } finally {
      setJiraLoading(false);
    }
  };

  const handleConnectGithub = async (e: FormEvent) => {
    e.preventDefault();
    if (!project) return;
    setGithubError(null);
    setGithubFieldErrors({});
    setGithubLoading(true);
    try {
      const conn = await connectGithub(project.id, { repo, token, baseBranch: baseBranch || undefined });
      setGithub(conn);
      setJustConnectedWebhookSecret(conn.webhookSecret ?? null);
      setRepo('');
      setToken('');
      setBaseBranch('');
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors?.length) {
        setGithubFieldErrors(Object.fromEntries(err.fieldErrors.map((f) => [f.path, f.message])));
      } else if (err instanceof ApiError) {
        setGithubError(err.message);
      } else {
        setGithubError('Something went wrong. Please try again.');
      }
    } finally {
      setGithubLoading(false);
    }
  };

  const handleDisconnectGithub = async () => {
    if (!project) return;
    setGithubLoading(true);
    try {
      const conn = await disconnectGithub(project.id);
      setGithub(conn);
      setJustConnectedWebhookSecret(null);
      setScan(null);
    } finally {
      setGithubLoading(false);
    }
  };

  const handleScanRepo = async () => {
    if (!project) return;
    setScanError(null);
    setScanBusy(true);
    try {
      const { scan: created } = await scanGithubRepo(project.id);
      setScan(created);
    } catch (err) {
      setScanError(err instanceof ApiError ? err.message : 'Could not start the scan. Please try again.');
    } finally {
      setScanBusy(false);
    }
  };

  // Polls the just-triggered scan until it leaves Queued/Processing, so the
  // user gets feedback here without needing to jump to Report Intake.
  useEffect(() => {
    if (!project || !scan || (scan.status !== 'Queued' && scan.status !== 'Processing')) return;
    const timer = setTimeout(() => {
      getScan(project.id, scan.id)
        .then(({ scan: updated }) => setScan(updated))
        .catch(() => {});
    }, 3000);
    return () => clearTimeout(timer);
  }, [project, scan]);

  const startEditingSla = () => {
    if (!project) return;
    setSlaDraft(project.slaPolicyDays);
    setSlaError(null);
    setEditingSla(true);
  };

  const cancelEditingSla = () => {
    setEditingSla(false);
    setSlaDraft(null);
    setSlaError(null);
  };

  const handleSaveSla = async (e: FormEvent) => {
    e.preventDefault();
    if (!project || !slaDraft) return;
    setSlaSaving(true);
    setSlaError(null);
    try {
      await updateSlaPolicy(project.id, slaDraft);
      refreshProject();
      setEditingSla(false);
      setSlaDraft(null);
    } catch (err) {
      setSlaError(err instanceof ApiError ? (err.fieldErrors?.[0]?.message ?? err.message) : 'Could not save the SLA policy.');
    } finally {
      setSlaSaving(false);
    }
  };

  const loadTeamsForOrg = (orgId: string) => {
    setTeamsLoading(true);
    listTeams(orgId)
      .then(({ teams: t }) => setTeams(t))
      .catch(() => setTeams([]))
      .finally(() => setTeamsLoading(false));
  };

  const startEditingTeam = () => {
    if (!project) return;
    setTeamError(null);
    setEditingTeam(true);
    // Pick the org from the project's current org (or, for an unassigned
    // project, the org selected in the switcher, else the first org the user
    // belongs to), then load that org's teams. The current team selection is
    // preserved only when we're seeding the project's own org.
    const seedOrg = project.orgId ?? selectedOrgId ?? orgs?.[0]?.id ?? '';
    setOrgDraftId(seedOrg);
    setTeamDraftIds(seedOrg === project.orgId ? project.teams.map((t) => t.id) : []);
    if (seedOrg) {
      loadTeamsForOrg(seedOrg);
    } else {
      setTeams([]);
    }
  };

  // Switching the org clears the team selection — teams from another org no
  // longer apply — and loads the newly selected org's teams.
  const handleOrgChange = (orgId: string) => {
    setOrgDraftId(orgId);
    setTeamDraftIds([]);
    setTeams([]);
    if (orgId) loadTeamsForOrg(orgId);
  };

  const cancelEditingTeam = () => {
    setEditingTeam(false);
    setOrgDraftId('');
    setTeamDraftIds([]);
    setTeams([]);
    setTeamError(null);
  };

  const handleSaveTeam = async (e: FormEvent) => {
    e.preventDefault();
    if (!project) return;
    setTeamSaving(true);
    setTeamError(null);
    try {
      await updateProjectSettings(project.id, { teamIds: teamDraftIds });
      refreshProject();
      setEditingTeam(false);
    } catch (err) {
      setTeamError(err instanceof ApiError ? (err.fieldErrors?.[0]?.message ?? err.message) : 'Could not save the project teams.');
    } finally {
      setTeamSaving(false);
    }
  };

  const handleDeleteProject = async (e: FormEvent) => {
    e.preventDefault();
    if (!project) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteProject(project.id, deleteConfirmText);
      navigate('/projects');
    } catch (err) {
      setDeleteError(err instanceof ApiError ? err.message : 'Could not delete this project.');
      setDeleteBusy(false);
    }
  };

  return (
    <main className="ws-page ws-page--settings">
      <WorkspaceBreadcrumb current="Settings" />
      <div className="ws-divider" />

      <section className="ws-card settings-section">
        <div className="ws-card-eyebrow">Account</div>
        <h2 className="ws-card-title">Profile</h2>
        <div className="settings-profile-row">
          <div className="settings-profile-avatar" style={getAvatarStyle(user)}>{getInitials(user)}</div>
          <div className="settings-profile-info">
            <div className="settings-profile-name">{getDisplayName(user)}</div>
            {user?.email && <div className="settings-profile-email">{user.email}</div>}
          </div>
          {project && <span className="settings-role-badge" style={{ textTransform: 'capitalize' }}>{project.myRole}</span>}
          <Link to="/settings" className="ws-btn ws-btn-secondary">Edit profile</Link>
        </div>
      </section>

      <section className="ws-card settings-section">
        <div className="ws-card-eyebrow">Project</div>
        <h2 className="settings-h2" style={{ marginBottom: 6 }}>Teams</h2>
        <div className="ws-card-hint">The teams this project belongs to. Determines how it rolls up in the organization view.</div>

        {editingTeam ? (
          <form onSubmit={handleSaveTeam}>
            {teamError && <div className="settings-jira-error" role="alert">{teamError}</div>}
            {/* Step 1: pick the organization (moving across orgs re-homes the project). */}
            <div className="settings-jira-field" style={{ marginTop: 12 }}>
              <label htmlFor="org-select" className="settings-field-label">Organization</label>
              {orgs && orgs.length > 0 ? (
                <select
                  id="org-select"
                  className="settings-jira-input"
                  value={orgDraftId}
                  onChange={(e) => handleOrgChange(e.target.value)}
                >
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>{o.name}</option>
                  ))}
                </select>
              ) : (
                <div className="ws-card-hint" style={{ marginBottom: 0 }}>You don&rsquo;t belong to any organizations yet.</div>
              )}
            </div>
            {/* Step 2: pick one or more teams within that organization. */}
            <div className="settings-jira-field" style={{ marginTop: 12 }}>
              <label className="settings-field-label">Teams</label>
              {teamsLoading ? (
                <div className="ws-card-hint" style={{ marginBottom: 0 }}>Loading teams…</div>
              ) : teams.length > 0 ? (
                <>
                  {teamDraftIds.length > 0 && (
                    <div className="new-project-chips">
                      {teamDraftIds.map((id) => {
                        const team = teams.find((t) => t.id === id);
                        return (
                          <span key={id} className="new-project-chip">
                            {team?.name ?? id}
                            <button
                              type="button"
                              className="new-project-chip-remove"
                              onClick={() => setTeamDraftIds((prev) => prev.filter((x) => x !== id))}
                              aria-label={`Remove ${team?.name ?? 'team'}`}
                            >
                              ✕
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}
                  <div className="new-project-suggestions">
                    <span className="new-project-suggestions-label">Add to team:</span>
                    {teams.filter((t) => !teamDraftIds.includes(t.id)).map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className="new-project-suggestion-chip"
                        onClick={() => setTeamDraftIds((prev) => [...prev, t.id])}
                      >
                        + {t.name}
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <div className="ws-card-hint" style={{ marginBottom: 0 }}>
                  This organization has no teams yet — create one from its settings first, then assign the project here.
                </div>
              )}
            </div>
            <div className="settings-jira-actions" style={{ marginTop: 16 }}>
              <button type="submit" className="ws-btn ws-btn-primary" disabled={teamSaving}>
                {teamSaving ? 'Saving…' : 'Save'}
              </button>
              <button type="button" className="ws-btn ws-btn-secondary" onClick={cancelEditingTeam} disabled={teamSaving}>
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <>
            <div style={{ marginTop: 12 }}>
              <div className="settings-field-label">Teams</div>
              <div className="settings-field-value">
                {project && project.teams.length > 0 ? project.teams.map((t) => t.name).join(', ') : '—'}
                {project?.orgId && orgs?.some((o) => o.id === project.orgId) && (
                  <span style={{ color: 'var(--color-text-muted)', fontWeight: 400 }}>
                    {' · '}{orgs.find((o) => o.id === project.orgId)!.name}
                  </span>
                )}
              </div>
            </div>
            <button
              className="ws-btn ws-btn-secondary"
              style={{ marginTop: 16 }}
              onClick={startEditingTeam}
              disabled={!project || !canManageProject(project.myRole)}
              title={project && !canManageProject(project.myRole) ? 'Only admins can change the teams.' : undefined}
            >
              Change teams
            </button>
          </>
        )}
      </section>

      <section className="ws-card settings-section">
        <div className="settings-section-header">
          <div>
            <div className="ws-card-eyebrow">Integration</div>
            <h2 className="settings-h2">Jira</h2>
          </div>
          {jira && (
            <span className="ws-dot-status" style={{ color: jira.connected ? 'var(--color-success)' : 'var(--color-red-text)' }}>
              <span className="ws-dot" style={{ background: jira.connected ? 'var(--color-green)' : 'var(--color-critical)' }} />
              {jira.connected ? 'Connected' : 'Disconnected'}
            </span>
          )}
        </div>

        {jira?.connected ? (
          <>
            {jiraConnectNote && <div className="settings-jira-synced" role="status">{jiraConnectNote}</div>}
            <div className="settings-jira-grid">
              <div>
                <div className="settings-field-label">Site</div>
                <div className="settings-field-value">{jira.site}</div>
              </div>
              <div>
                <div className="settings-field-label">Project key</div>
                <div className="settings-field-value ws-mono">{jira.projectKey}</div>
              </div>
            </div>
            <div className="settings-jira-actions">
              {project && canManageProject(project.myRole) && (
                <button className="ws-btn ws-btn-danger-outline" onClick={handleDisconnect} disabled={jiraLoading}>
                  Disconnect
                </button>
              )}
              {jira.connectedAt && (
                <span className="settings-jira-synced">Connected since {formatConnectedAt(jira.connectedAt)}</span>
              )}
            </div>
          </>
        ) : project && !canManageProject(project.myRole) ? (
          <div className="ws-card-hint">Only admins can connect Jira for this project.</div>
        ) : (
          <div>
          {jiraOAuthError && <div className="settings-jira-error" role="alert">{jiraOAuthError}</div>}
          {(jira?.oauthAuthorized || jira?.accountOAuthAvailable) && !manualJiraFallback ? (
            <div>
              <div className="ws-card-hint" style={{ marginBottom: 12 }}>{jira.oauthAuthorized ? 'Atlassian is authorized for this project.' : 'Using your connected Atlassian account.'} Choose a site and project for this Bankai project.</div>
              <div className="settings-jira-grid">
                <div className="settings-jira-field">
                  <label htmlFor="jira-oauth-site" className="settings-field-label">Jira site</label>
                  <select id="jira-oauth-site" className="settings-jira-input" value={jiraOAuthCloudId} onChange={(event) => void handleJiraOAuthSite(event.target.value)} disabled={jiraOAuthBusy}>
                    <option value="">Choose a Jira site</option>
                    {jiraOAuthSites.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.url}</option>)}
                  </select>
                </div>
                <div className="settings-jira-field">
                  <label htmlFor="jira-oauth-project" className="settings-field-label">Jira project</label>
                  <select id="jira-oauth-project" className="settings-jira-input" value={jiraOAuthProjectKey} onChange={(event) => setJiraOAuthProjectKey(event.target.value)} disabled={!jiraOAuthCloudId || jiraOAuthBusy}>
                    <option value="">{jiraOAuthBusy ? 'Loading projects…' : 'Choose a project'}</option>
                    {jiraOAuthProjects.map((item) => <option key={item.id} value={item.key}>{item.key} · {item.name}</option>)}
                  </select>
                </div>
              </div>
              <div className="settings-jira-actions">
                <button type="button" className="ws-btn ws-btn-primary" onClick={() => void handleSelectJiraOAuthProject()} disabled={!jiraOAuthCloudId || !jiraOAuthProjectKey || jiraOAuthBusy}>
                  {jiraOAuthBusy ? 'Connecting…' : 'Connect selected project'}
                </button>
                <button type="button" className="settings-jira-toggle-link" onClick={() => setManualJiraFallback(true)}>Use API-token setup instead</button>
              </div>
            </div>
          ) : !manualJiraFallback ? (
            <div>
              <div className="ws-card-hint" style={{ marginBottom: 16 }}>Authorize Bankai with Atlassian, then select one of your accessible Jira sites and projects. You can continue using Bankai tickets if you skip Jira.</div>
              <div className="settings-jira-actions">
                <button type="button" className="ws-btn ws-btn-primary" onClick={() => void handleStartJiraOAuth()} disabled={jiraOAuthBusy}>
                  <JiraIcon size={16} />
                  {jiraOAuthBusy ? 'Opening Atlassian…' : 'Connect Jira with Atlassian'}
                </button>
                <button type="button" className="settings-jira-toggle-link" onClick={() => setManualJiraFallback(true)}>Use API-token setup instead</button>
              </div>
            </div>
          ) : null}
          {manualJiraFallback && <form onSubmit={handleConnect}>
            {jiraError && <div className="settings-jira-error" role="alert">{jiraError}</div>}
            <div className="ws-card-hint" style={{ marginBottom: 16 }}>
              New to Jira? <a href="https://www.atlassian.com/software/jira/free" target="_blank" rel="noreferrer">Create a free Jira site</a>, then{' '}
              <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noreferrer">generate an API token</a> to connect it here.
            </div>
            <div className="settings-jira-grid">
              <div className="settings-jira-field">
                <label htmlFor="jira-site" className="settings-field-label">Site URL</label>
                <input
                  id="jira-site"
                  className="settings-jira-input"
                  placeholder="yoursite.atlassian.net"
                  value={site}
                  onChange={(e) => setSite(e.target.value)}
                  required
                />
                {jiraFieldErrors.site && <div className="settings-jira-field-error">{jiraFieldErrors.site}</div>}
              </div>
              <div className="settings-jira-field">
                <label htmlFor="jira-key" className="settings-field-label">Project key</label>
                <input
                  id="jira-key"
                  className="settings-jira-input"
                  style={{ textTransform: 'uppercase' }}
                  placeholder="BNK"
                  value={projectKey}
                  onChange={(e) => setProjectKey(e.target.value)}
                  required
                />
                {jiraFieldErrors.projectKey && <div className="settings-jira-field-error">{jiraFieldErrors.projectKey}</div>}
              </div>
              <div className="settings-jira-field">
                <label htmlFor="jira-email" className="settings-field-label">Email</label>
                <input
                  id="jira-email"
                  type="email"
                  className="settings-jira-input"
                  placeholder="you@company.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
                {jiraFieldErrors.email && <div className="settings-jira-field-error">{jiraFieldErrors.email}</div>}
              </div>
              <div className="settings-jira-field">
                <label htmlFor="jira-token" className="settings-field-label">API token</label>
                <input
                  id="jira-token"
                  type="password"
                  className="settings-jira-input"
                  placeholder="Paste your Atlassian API token"
                  value={apiToken}
                  onChange={(e) => setApiToken(e.target.value)}
                  required
                />
                {jiraFieldErrors.apiToken && <div className="settings-jira-field-error">{jiraFieldErrors.apiToken}</div>}
              </div>
            </div>
            <div className="settings-jira-actions">
              <button type="submit" className="ws-btn ws-btn-primary" disabled={jiraLoading}>
                {jiraLoading ? 'Connecting…' : 'Connect'}
              </button>
              <button type="button" className="settings-jira-toggle-link" onClick={() => setManualJiraFallback(false)}>Back to Atlassian authorization</button>
            </div>
          </form>}
          </div>
        )}
      </section>

      <section className="ws-card settings-section">
        <div className="settings-section-header">
          <div>
            <div className="ws-card-eyebrow">Integration</div>
            <h2 className="settings-h2" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <GithubIcon size={18} />
              GitHub
            </h2>
          </div>
          {github && (
            <span className="ws-dot-status" style={{ color: github.connected ? 'var(--color-success)' : 'var(--color-red-text)' }}>
              <span className="ws-dot" style={{ background: github.connected ? 'var(--color-green)' : 'var(--color-critical)' }} />
              {github.connected ? 'Connected' : 'Disconnected'}
            </span>
          )}
        </div>

        {github === null ? (projectStatus.error ? <button type="button" onClick={() => void projectStatus.refresh()}>Retry GitHub connection status</button> : <span role="status">Checking GitHub connection…</span>) : github.connected ? (
          <>
            <div className="settings-jira-grid">
              <div>
                <div className="settings-field-label">Repository</div>
                <div className="settings-field-value ws-mono">{github.repo}</div>
              </div>
              <div>
                <div className="settings-field-label">Base branch</div>
                <div className="settings-field-value ws-mono">{github.defaultBranch}</div>
              </div>
            </div>

            {github.webhookRegistered ? (
              <>
                <div className="ws-card-hint" style={{ marginTop: 12 }}>
                  <span className="ws-dot" style={{ background: 'var(--color-green)', marginRight: 6 }} />
                  Repository automation is enabled — pushes to {github.defaultBranch} and pull request updates are scanned
                  against their exact commit. After you merge an AI fix, its ticket moves to Done when a scan no longer finds the problem.
                </div>
                {!github.workflowRunReporting && (
                  <div className="settings-jira-error" style={{ marginTop: 10, background: 'var(--color-warning-bg)', borderColor: 'var(--color-warning-border)', color: 'var(--color-warning-text)' }}>
                    This GitHub webhook does not report hosted CI results yet. Reconnect GitHub to update it, or add the <code>workflow_run</code> event to its event subscriptions.
                  </div>
                )}
              </>
            ) : github.webhookUrl ? (
              <div className="settings-jira-error" style={{ marginTop: 12, background: 'var(--color-warning-bg)', borderColor: 'var(--color-warning-border)', color: 'var(--color-warning-text)' }}>
                Auto-rescan on push and PR-merge ticket updates aren't set up — this token couldn't create a webhook
                automatically. Add one manually in the repo's Settings → Webhooks: payload URL <code>{github.webhookUrl}</code>,
                content type <code>application/json</code>, events <code>push</code>, <code>pull_request</code>, and <code>workflow_run</code>
                {justConnectedWebhookSecret ? (
                  <>
                    , and secret <code>{justConnectedWebhookSecret}</code> (shown once — reconnect GitHub to generate a
                    new one if you lose it).
                  </>
                ) : (
                  <>
                    , and the secret shown when you connected (reconnect GitHub if you need a new one).
                  </>
                )}
              </div>
            ) : null}

            <div className="settings-jira-actions" style={{ marginTop: 12 }}>
              {project && canManageProject(project.myRole) && (
                <button
                  className="ws-btn ws-btn-secondary"
                  onClick={handleScanRepo}
                  disabled={scanBusy || scan?.status === 'Queued' || scan?.status === 'Processing'}
                >
                  {scan?.status === 'Queued' || scan?.status === 'Processing' ? 'Scanning…' : 'Scan repository now'}
                </button>
              )}
              {project && canManageProject(project.myRole) && (
                <button className="ws-btn ws-btn-danger-outline" onClick={handleDisconnectGithub} disabled={githubLoading}>
                  Disconnect
                </button>
              )}
              {github.connectedAt && (
                <span className="settings-jira-synced">Connected since {formatConnectedAt(github.connectedAt)}</span>
              )}
            </div>

            {scanError && <div className="settings-jira-error" role="alert" style={{ marginTop: 12 }}>{scanError}</div>}
            {scan && (
              <div className="ws-card-hint" style={{ marginTop: 12 }}>
                {scan.status === 'Queued' && 'Scan queued — waiting for the next available worker…'}
                {scan.status === 'Processing' && 'Scanning the repository with Bankai scanners — this can take a few minutes for larger repos…'}
                {scan.status === 'Done' &&
                  `Scan complete: ${scan.findingCount ?? 0} finding(s) · ${scan.newDeltaCount} new · ${scan.changedCount} changed · ${scan.notDetectedCount} not detected (still open).`}
                {scan.scannerRuns.length > 0 && (
                  <div style={{ marginTop: 8 }}>Scanners: {scan.scannerRuns.map((run) => `${run.scanner} ${run.version} (${run.status}${run.status === 'complete' ? `, ${run.findings}` : run.reason ? `, ${run.reason}` : ''})`).join(' · ')}</div>
                )}

                {scan.status === 'Failed' && `Scan failed: ${scan.errorMessage ?? 'Unknown error.'}`}
              </div>
            )}
          </>
        ) : project && !canManageProject(project.myRole) ? (
          <div className="ws-card-hint">Only admins can connect GitHub for this project.</div>
        ) : githubAccount === null && !useManualPat ? (accountStatus.error ? <button type="button" onClick={() => void accountStatus.refresh()}>Retry GitHub connection status</button> : <span role="status">Checking GitHub connection…</span>) : githubAccount?.connected && !useManualPat ? (
          <div>
            <div className="ws-card-hint" style={{ marginBottom: 16 }}>
              Pick a repository from your connected GitHub account (@{githubAccount.login}). Bankai will scan it with
              AI, populate AI Triage with findings and detailed remediation guidance, and open a remediation branch
              for each one.
            </div>
            {project && <p className="ws-card-hint">Private Jenkins checkouts also require the Bankai GitHub App grant for this repository. After selecting the repository, use the link shown in the Jenkins setup card to authorize it once.</p>}
            {pickerError && <div className="settings-jira-error" role="alert" style={{ marginBottom: 12 }}>{pickerError}</div>}
            <div className="settings-jira-field" style={{ marginBottom: 12 }}>
              <label htmlFor="picker-base-branch" className="settings-field-label">Base branch (optional)</label>
              <input
                id="picker-base-branch"
                className="settings-jira-input"
                placeholder="main"
                value={pickerBaseBranch}
                onChange={(e) => setPickerBaseBranch(e.target.value)}
                disabled={pickerBusy}
              />
            </div>
            <RepoPicker onSelect={(picked) => void handlePickRepo(picked)} selectedFullName={null} />
            {pickerBusy && <div className="ws-card-hint" style={{ marginTop: 10 }}>Connecting…</div>}
            <button
              type="button"
              className="settings-jira-toggle-link"
              style={{ marginTop: 14 }}
              onClick={() => setUseManualPat(true)}
            >
              Use a personal access token instead
            </button>
          </div>
        ) : (
          <form onSubmit={handleConnectGithub}>
            {githubError && <div className="settings-jira-error" role="alert">{githubError}</div>}
            <div className="ws-card-hint" style={{ marginBottom: 16 }}>
              Connect a repository so Bankai can scan it with Trivy, Semgrep, Bandit, Gitleaks, OSV Scanner, npm audit,
              and pip-audit, populate AI Triage with findings, and open remediation branches and pull requests.
              Your team reviews and merges each pull request manually. Push webhooks can trigger scans automatically.
              Generate a{' '}
              <a href="https://github.com/settings/tokens?type=beta" target="_blank" rel="noreferrer">personal access token</a>{' '}
              with: Contents (read/write), Pull requests (read/write), and Webhooks (read/write). Classic tokens need
              the "repo" scope.
            </div>
            {!githubAccount?.connected && (
              <div className="ws-card-hint" style={{ marginBottom: 16 }}>
                Or <Link to="/settings">connect your GitHub account</Link> once to pick from a list of your
                repositories here instead of typing one in.
              </div>
            )}
            <div className="settings-jira-grid">
              <div className="settings-jira-field">
                <label htmlFor="github-repo" className="settings-field-label">Repository</label>
                <input
                  id="github-repo"
                  className="settings-jira-input"
                  placeholder="owner/repo"
                  value={repo}
                  onChange={(e) => setRepo(e.target.value)}
                  required
                />
                {githubFieldErrors.repo && <div className="settings-jira-field-error">{githubFieldErrors.repo}</div>}
              </div>
              <div className="settings-jira-field">
                <label htmlFor="github-base-branch" className="settings-field-label">Base branch (optional)</label>
                <input
                  id="github-base-branch"
                  className="settings-jira-input"
                  placeholder="main"
                  value={baseBranch}
                  onChange={(e) => setBaseBranch(e.target.value)}
                />
                {githubFieldErrors.baseBranch && <div className="settings-jira-field-error">{githubFieldErrors.baseBranch}</div>}
              </div>
              <div className="settings-jira-field">
                <label htmlFor="github-token" className="settings-field-label">Personal access token</label>
                <input
                  id="github-token"
                  type="password"
                  className="settings-jira-input"
                  placeholder="Paste your GitHub token"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  required
                />
                {githubFieldErrors.token && <div className="settings-jira-field-error">{githubFieldErrors.token}</div>}
              </div>
            </div>
            <div className="settings-jira-actions">
              <button type="submit" className="ws-btn ws-btn-primary" disabled={githubLoading}>
                {githubLoading ? 'Connecting…' : 'Connect'}
              </button>
              {githubAccount?.connected && (
                <button type="button" className="settings-jira-toggle-link" onClick={() => setUseManualPat(false)}>
                  Pick from your GitHub repos instead
                </button>
              )}
            </div>
          </form>
        )}
      </section>

      {project && <VerificationSetup projectId={project.id} role={project.myRole} />}

      {project && <RepositoryProfile key={project.id} projectId={project.id} role={project.myRole} />}

      <section className="ws-card settings-section">
        <div className="ws-card-eyebrow">Remediation</div>
        <h2 className="settings-h2" style={{ marginBottom: 6 }}>SLA policy</h2>
        <div className="ws-card-hint">
          Days allowed to remediate a CVIT before it&rsquo;s marked Missed SLA. &ldquo;Approaching&rdquo; fires inside the last 20% of the window.
        </div>

        {editingSla && slaDraft ? (
          <form onSubmit={handleSaveSla}>
            {slaError && <div className="settings-jira-error" role="alert">{slaError}</div>}
            <div className="settings-sla-grid">
              {SLA_TIERS.map((tier) => (
                <div key={tier.key} className="settings-jira-field">
                  <label htmlFor={`sla-${tier.key}`} className="settings-field-label">
                    <span className={`ws-badge ${tier.badgeClass}`} style={{ fontSize: 10.5, padding: '3px 10px' }}>{tier.label}</span>
                  </label>
                  <input
                    id={`sla-${tier.key}`}
                    type="number"
                    min={1}
                    max={3650}
                    className="settings-jira-input"
                    value={slaDraft[tier.key]}
                    onChange={(e) => setSlaDraft({ ...slaDraft, [tier.key]: Number(e.target.value) })}
                    required
                  />
                </div>
              ))}
            </div>
            <div className="settings-jira-actions" style={{ marginTop: 16 }}>
              <button type="submit" className="ws-btn ws-btn-primary" disabled={slaSaving}>
                {slaSaving ? 'Saving…' : 'Save thresholds'}
              </button>
              <button type="button" className="ws-btn ws-btn-secondary" onClick={cancelEditingSla} disabled={slaSaving}>
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="settings-sla-grid">
              {SLA_TIERS.map((tier) => (
                <div key={tier.key} className="ws-stat-tile">
                  <span className={`ws-badge ${tier.badgeClass}`} style={{ fontSize: 10.5, padding: '3px 10px' }}>{tier.label}</span>
                  <div className="settings-sla-value-row">
                    <span className="settings-sla-value">{project?.slaPolicyDays[tier.key] ?? '—'}</span>
                    <span className="settings-sla-unit">days</span>
                  </div>
                </div>
              ))}
            </div>
            <button
              className="ws-btn ws-btn-secondary"
              style={{ marginTop: 16 }}
              onClick={startEditingSla}
              disabled={!project || !canManageProject(project.myRole)}
              title={project && !canManageProject(project.myRole) ? 'Only admins can edit the SLA policy.' : undefined}
            >
              Edit thresholds
            </button>
          </>
        )}
      </section>

      <section className="ws-card settings-section">
        <div className="ws-card-eyebrow">Alerts</div>
        <h2 className="settings-h2">Notifications</h2>
        <div>
          {NOTIF_DEFS.map((d) => {
            const on = notifs[d.key];
            return (
              <div key={d.key} className="settings-notif-row">
                <div className="settings-notif-info">
                  <div className="settings-notif-title">{d.title}</div>
                  <div className="settings-notif-desc">{d.desc}</div>
                </div>
                <button
                  className={`ws-toggle ${on ? 'ws-toggle--on' : ''}`}
                  onClick={() => setNotifs((prev) => ({ ...prev, [d.key]: !prev[d.key] }))}
                >
                  <span className="ws-toggle-knob" />
                </button>
              </div>
            );
          })}
        </div>
      </section>

      <section className="ws-card settings-section">
        <div className="settings-team-header">
          <div>
            <div className="ws-card-eyebrow">Access</div>
            <h2 className="settings-h2">Team</h2>
          </div>
          {project && canManageProject(project.myRole) && (
            <button
              className="ws-btn ws-btn-primary"
              style={{ padding: '9px 18px', fontSize: 13 }}
              onClick={() => {
                setShowInviteForm((v) => !v);
                setInviteError(null);
                setGeneratedInviteUrl(null);
              }}
            >
              Invite member
            </button>
          )}
        </div>

        {showInviteForm && (
          <form onSubmit={handleInvite} style={{ marginBottom: 20 }}>
            {inviteError && <div className="settings-jira-error" role="alert">{inviteError}</div>}
            {generatedInviteUrl ? (
              <div className="settings-jira-field">
                <label className="settings-field-label">Invite link — copy and send this yourself</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="settings-jira-input"
                    readOnly
                    value={generatedInviteUrl}
                    onFocus={(e) => e.target.select()}
                  />
                  <button
                    type="button"
                    className="ws-btn ws-btn-secondary"
                    onClick={() => void navigator.clipboard.writeText(generatedInviteUrl)}
                  >
                    Copy
                  </button>
                </div>
              </div>
            ) : (
              <div className="settings-jira-grid">
                <div className="settings-jira-field">
                  <label htmlFor="invite-email" className="settings-field-label">Email</label>
                  <input
                    id="invite-email"
                    type="email"
                    className="settings-jira-input"
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    required
                  />
                </div>
                <div className="settings-jira-field">
                  <label htmlFor="invite-role" className="settings-field-label">Role</label>
                  <select
                    id="invite-role"
                    className="settings-jira-input"
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as Exclude<MemberRole, 'owner'>)}
                  >
                    <option value="admin">Admin</option>
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                  </select>
                </div>
              </div>
            )}
            <div className="settings-jira-actions" style={{ marginTop: 16 }}>
              {generatedInviteUrl ? (
                <button
                  type="button"
                  className="ws-btn ws-btn-secondary"
                  onClick={() => {
                    setShowInviteForm(false);
                    setGeneratedInviteUrl(null);
                  }}
                >
                  Done
                </button>
              ) : (
                <button type="submit" className="ws-btn ws-btn-primary" disabled={inviteBusy}>
                  {inviteBusy ? 'Inviting…' : 'Send invite'}
                </button>
              )}
            </div>
          </form>
        )}

        {membersError && <div className="settings-jira-error" role="alert">{membersError}</div>}

        <div className="settings-team-head">
          <span>Member</span><span>Role</span><span className="ws-col-right">Access</span>
        </div>
        {(members ?? []).map((m, i) => {
          const style = ROLE_STYLE[m.role];
          const canManage = !!project && canManageProject(project.myRole);
          const isOwner = m.role === 'owner';
          return (
            <div key={m.id} className="settings-team-row">
              <span className="settings-team-member">
                <span className="ws-avatar-chip" style={{ background: AVATAR_COLORS[i % AVATAR_COLORS.length] }}>
                  {initialsFrom(m.name)}
                </span>
                <span className="settings-team-member-text">
                  <span className="settings-team-member-name">{m.name}</span>
                  {m.email && <span className="settings-team-member-email">{m.email}</span>}
                </span>
              </span>
              <span>
                {canManage && !isOwner ? (
                  <select
                    className="ws-select"
                    value={m.role}
                    disabled={memberActionBusy === m.id}
                    onChange={(e) => void handleRoleChange(m.id, e.target.value as Exclude<MemberRole, 'owner'>)}
                  >
                    <option value="admin">Admin</option>
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                  </select>
                ) : (
                  <span
                    className="ws-badge ws-badge--outline"
                    style={{ borderColor: style.border, color: style.color, textTransform: 'capitalize' }}
                  >
                    {m.role}
                  </span>
                )}
              </span>
              <span className="ws-col-right settings-team-access" style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 12 }}>
                {style.access}
                {canManage && !isOwner && (
                  <button
                    style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, fontSize: 11.5, color: 'var(--color-red)', fontWeight: 600 }}
                    disabled={memberActionBusy === m.id}
                    onClick={() => void handleRemoveMember(m.id)}
                  >
                    Remove
                  </button>
                )}
              </span>
            </div>
          );
        })}

        {(invites ?? []).length > 0 && (
          <>
            <div className="settings-team-head" style={{ marginTop: 10 }}>
              <span>Pending invite</span><span>Role</span><span className="ws-col-right"></span>
            </div>
            {(invites ?? []).map((inv) => (
              <div key={inv.id} className="settings-team-row">
                <span className="settings-team-member">
                  <span className="settings-team-member-text">
                    <span className="settings-team-member-name">{inv.email}</span>
                    <span className="settings-team-member-email">Invited {new Date(inv.createdAt).toLocaleDateString()}</span>
                  </span>
                </span>
                <span><span className="ws-badge ws-badge--outline" style={{ textTransform: 'capitalize' }}>{inv.role}</span></span>
                <span className="ws-col-right" style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10 }}>
                  <button
                    className="ws-btn ws-btn-secondary"
                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                    onClick={() => void navigator.clipboard.writeText(inviteLink(inv.token))}
                  >
                    Copy link
                  </button>
                  {project && canManageProject(project.myRole) && (
                    <button
                      className="ws-btn ws-btn-danger-outline"
                      style={{ padding: '4px 10px', fontSize: 11.5 }}
                      disabled={memberActionBusy === inv.id}
                      onClick={() => void handleRevokeInvite(inv.id)}
                    >
                      Revoke
                    </button>
                  )}
                </span>
              </div>
            ))}
          </>
        )}
      </section>

      {project?.myRole === 'owner' && (
        <section className="ws-card settings-section" style={{ borderColor: 'var(--color-red)' }}>
          <div className="ws-card-eyebrow" style={{ color: 'var(--color-red)' }}>Danger zone</div>
          <h2 className="settings-h2">Delete project</h2>
          <div className="ws-card-hint">
            Permanently deletes this project and everything in it — scans, findings, tickets, activity history, and
            all team members and invites. This cannot be undone.
          </div>

          {!showDeleteConfirm ? (
            <button
              className="ws-btn ws-btn-danger-outline"
              style={{ marginTop: 16 }}
              onClick={() => {
                setShowDeleteConfirm(true);
                setDeleteConfirmText('');
                setDeleteError(null);
              }}
            >
              Delete project
            </button>
          ) : (
            <form onSubmit={handleDeleteProject} style={{ marginTop: 16 }}>
              {deleteError && <div className="settings-jira-error" role="alert">{deleteError}</div>}
              <div className="settings-jira-field">
                <label htmlFor="delete-confirm" className="settings-field-label">
                  Type <strong>{project.name}</strong> to confirm
                </label>
                <input
                  id="delete-confirm"
                  className="settings-jira-input"
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  autoFocus
                  required
                />
              </div>
              <div className="settings-jira-actions" style={{ marginTop: 16 }}>
                <button
                  type="submit"
                  className="ws-btn"
                  style={{ background: 'var(--color-red)', color: '#fff' }}
                  disabled={deleteBusy || deleteConfirmText !== project.name}
                >
                  {deleteBusy ? 'Deleting…' : 'Permanently delete this project'}
                </button>
                <button type="button" className="ws-btn ws-btn-secondary" onClick={() => setShowDeleteConfirm(false)} disabled={deleteBusy}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </section>
      )}
    </main>
  );
}
