import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import mark from '../../assets/bankai-mark.svg';
import wordmark from '../../assets/bankai-wordmark.svg';
import { desktopDownloadHref, MAC_BETA_NOTE } from '../../lib/desktop-download';
import { AppleGlyph, WindowsGlyph } from '../landing/BrandMarks';
import LandingFooter from '../landing/LandingFooter';
import '../landing/Landing.css';
import './Docs.css';

const REPO = 'https://github.com/Bankai-Security/bankai-security-remediation-platform';

interface TocGroup {
  label: string;
  items: { id: string; title: string }[];
}

const TOC: TocGroup[] = [
  {
    label: 'Start here',
    items: [
      { id: 'overview', title: 'What Bankai does' },
      { id: 'quick-start', title: 'Quick start' },
    ],
  },
  {
    label: 'Set up',
    items: [
      { id: 'install', title: 'Install Bankai Desktop' },
      { id: 'docker', title: 'Configure Docker' },
      { id: 'jenkins', title: 'Configure Jenkins' },
      { id: 'jenkinsfile', title: 'The Jenkinsfile' },
      { id: 'ci-provider', title: 'Choose a CI provider' },
      { id: 'deployment', title: 'Deployment verification' },
      { id: 'integrations', title: 'GitHub and Jira' },
    ],
  },
  {
    label: 'How it works',
    items: [
      { id: 'intake', title: 'Intake and scanning' },
      { id: 'triage', title: 'Triage and SLAs' },
      { id: 'tickets', title: 'Tickets and Jira sync' },
      { id: 'fixes', title: 'Fix pull requests' },
      { id: 'verification', title: 'Verification and retries' },
      { id: 'security', title: 'Security and data' },
    ],
  },
  {
    label: 'Reference',
    items: [
      { id: 'self-host', title: 'Self-host Bankai' },
      { id: 'troubleshooting', title: 'Troubleshooting' },
    ],
  },
];

const ALL_IDS = TOC.flatMap((group) => group.items.map((item) => item.id));

/** The section nearest the top of the viewport, for the sidebar's current-page marker. */
function useActiveSection(ids: string[]) {
  const [active, setActive] = useState(ids[0]);
  useEffect(() => {
    const visible = new Map<string, boolean>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) visible.set(entry.target.id, entry.isIntersecting);
        const first = ids.find((id) => visible.get(id));
        if (first) setActive(first);
      },
      { rootMargin: '-80px 0px -65% 0px', threshold: 0 },
    );
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [ids]);
  return active;
}

function Code({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="ldg-terminal docs-code">
      <div className="ldg-terminal-bar" aria-hidden="true">
        <span className="ldg-terminal-dot" />
        <span className="ldg-terminal-dot" />
        <span className="ldg-terminal-dot" />
        <span className="ldg-terminal-title">{title}</span>
      </div>
      <pre className="ldg-terminal-body">{children}</pre>
    </div>
  );
}

function Note({ kind = 'note', children }: { kind?: 'note' | 'warn'; children: ReactNode }) {
  return (
    <aside className={`docs-note docs-note-${kind}`}>
      <span className="docs-note-label">{kind === 'warn' ? 'heads up' : 'note'}</span>
      <div>{children}</div>
    </aside>
  );
}

function Section({ id, kicker, title, children }: { id: string; kicker: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="docs-section" aria-labelledby={`${id}-title`}>
      <p className="ldg-kicker">{kicker}</p>
      <h2 id={`${id}-title`} className="docs-h2">
        <a href={`#${id}`} className="docs-anchor">
          {title}
        </a>
      </h2>
      {children}
    </section>
  );
}

function Steps({ children }: { children: ReactNode }) {
  return <ol className="docs-steps">{children}</ol>;
}

export default function Docs() {
  const active = useActiveSection(ALL_IDS);

  useEffect(() => {
    document.title = 'Documentation · Bankai';
    if (!window.location.hash) window.scrollTo(0, 0);
    else document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, []);

  return (
    <div className="landing">
      <header className="ldg-nav ldg-nav-scrolled">
        <div className="ldg-nav-inner">
          <Link to="/" className="ldg-nav-brand" aria-label="Bankai home">
            <img src={mark} alt="" className="ldg-brand-mark" />
            <img src={wordmark} alt="Bankai" className="ldg-brand-wordmark" />
          </Link>
          <span className="docs-nav-crumb">/ docs</span>
          <div className="ldg-nav-actions">
            <Link to="/login" className="ldg-nav-login">
              Log in
            </Link>
            <Link to="/signup" className="ldg-btn-primary ldg-btn-nav">
              Get started
            </Link>
          </div>
        </div>
      </header>

      <div className="docs-shell">
        <nav className="docs-sidebar" aria-label="Documentation">
          {TOC.map((group) => (
            <div key={group.label} className="docs-toc-group">
              <p className="docs-toc-head">{group.label}</p>
              <ul>
                {group.items.map((item) => (
                  <li key={item.id}>
                    <a
                      href={`#${item.id}`}
                      className={`docs-toc-link ${active === item.id ? 'docs-toc-link-active' : ''}`}
                      aria-current={active === item.id ? 'location' : undefined}
                    >
                      {item.title}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>

        <main className="docs-main">
          <div className="docs-intro">
            <p className="ldg-kicker">documentation</p>
            <h1 className="docs-h1">Bankai, from install to merged fix.</h1>
            <p className="docs-lead">
              How to install Bankai Desktop, get Docker and Jenkins running, connect your repositories, and what
              Bankai does with a finding from the moment it is scanned to the pull request your team merges.
            </p>
          </div>

          <details className="docs-mobile-toc">
            <summary>On this page</summary>
            {TOC.map((group) => (
              <div key={group.label} className="docs-toc-group">
                <p className="docs-toc-head">{group.label}</p>
                <ul>
                  {group.items.map((item) => (
                    <li key={item.id}>
                      <a href={`#${item.id}`} className="docs-toc-link">
                        {item.title}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </details>

          {/* ---------------- start here ---------------- */}

          <Section id="overview" kicker="start here" title="What Bankai does">
            <p>
              Scanners find vulnerabilities. Bankai owns everything after the scan: it normalizes findings, tracks
              them against an SLA, turns them into tickets, writes the code fix, opens a pull request, and builds and
              tests that pull request on your own CI. Your team reviews and merges. Bankai never merges.
            </p>
            <Code title="the loop">
              <span className="ldg-t-cmd">scan / report</span>
              <span className="ldg-t-dim"> → </span>
              <span className="ldg-t-cmd">findings</span>
              <span className="ldg-t-dim"> → </span>
              <span className="ldg-t-cmd">triage</span>
              <span className="ldg-t-dim"> → </span>
              <span className="ldg-t-cmd">tickets</span>
              <span className="ldg-t-dim"> → </span>
              <span className="ldg-t-cmd">jira</span>
              {'\n'}
              <span className="ldg-t-dim">  → </span>
              <span className="ldg-t-cmd">fix PR</span>
              <span className="ldg-t-dim"> → </span>
              <span className="ldg-t-cmd">CI build + test</span>
              <span className="ldg-t-dim"> → </span>
              <span className="ldg-t-cmd">deploy check</span>
              <span className="ldg-t-dim"> → </span>
              <span className="ldg-t-ok">your review + merge</span>
            </Code>
            <p>Bankai comes in two parts:</p>
            <ul className="docs-list">
              <li>
                <strong>The Bankai web app</strong> holds your organization, projects, findings, tickets and activity.
                Everything except CI runs here.
              </li>
              <li>
                <strong>Bankai Desktop</strong> (Windows and Mac) is the same app plus a Jenkins connection. It runs
                fix pull requests through Jenkins on your own computer, so Jenkins never has to be exposed to the
                internet.
              </li>
            </ul>
          </Section>

          <Section id="quick-start" kicker="start here" title="Quick start">
            <Steps>
              <li>
                <strong>Create an account.</strong> <Link to="/signup">Sign up</Link> with email, Google or GitHub, and
                create or join an organization.
              </li>
              <li>
                <strong>Create a project.</strong> One project per repository or application. Pick the GitHub
                repository it manages.
              </li>
              <li>
                <strong>Get findings in.</strong> Connecting GitHub queues the first repository scan automatically. You
                can also upload a CSV from any scanner on <em>Report Intake</em>.
              </li>
              <li>
                <strong>Triage and ticket.</strong> Review findings on <em>AI Triage</em>, then promote them into
                tickets. Connect Jira if your team tracks work there.
              </li>
              <li>
                <strong>Assign a ticket for a fix.</strong> Bankai writes the change and opens a pull request on a{' '}
                <code>bankai/fix-*</code> branch.
              </li>
              <li>
                <strong>Verify it (optional, recommended).</strong> <a href="#install">Install Bankai Desktop</a> and{' '}
                <a href="#jenkins">connect Jenkins</a>, or use <a href="#ci-provider">hosted CI</a>, so every fix is
                built and tested before anyone reviews it.
              </li>
            </Steps>
            <Note>
              Scanning, triage, ticketing and fix pull requests all work without CI. Verification adds the evidence:
              a green build on the exact commit you are about to review.
            </Note>
          </Section>

          {/* ---------------- set up ---------------- */}

          <Section id="install" kicker="set up" title="Install Bankai Desktop">
            <p>
              Bankai Desktop signs in with the same account as the web app. Download the build for your computer:
            </p>
            <div className="docs-downloads">
              <a href={desktopDownloadHref('docs', undefined, 'windows')} className="ldg-btn-primary">
                <WindowsGlyph />
                Download for Windows
              </a>
              <a href={desktopDownloadHref('docs', undefined, 'mac')} className="ldg-btn-secondary">
                <AppleGlyph />
                Download for Mac
              </a>
            </div>
            <div className="docs-table-wrap">
              <table className="docs-table">
                <thead>
                  <tr>
                    <th scope="col">Platform</th>
                    <th scope="col">File</th>
                    <th scope="col">Requires</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Windows</td>
                    <td>
                      <code>Bankai-Setup.exe</code>
                    </td>
                    <td>Windows 10 or 11, 64-bit</td>
                  </tr>
                  <tr>
                    <td>Mac (beta)</td>
                    <td>
                      <code>Bankai-mac.dmg</code>
                    </td>
                    <td>macOS 11 or later, Apple Silicon or Intel</td>
                  </tr>
                  <tr>
                    <td>Linux</td>
                    <td className="docs-muted">Coming soon</td>
                    <td className="docs-muted">-</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <h3 className="docs-h3">Windows</h3>
            <Steps>
              <li>
                Run <code>Bankai-Setup.exe</code>. The installer is not code-signed yet, so SmartScreen may warn you:
                choose <strong>More info › Run anyway</strong>.
              </li>
              <li>Sign in. Sign-in opens in your browser and comes straight back to the app.</li>
              <li>
                Bankai stays in the system tray when you close the window, so remediation keeps running in the
                background. It starts with Windows.
              </li>
            </Steps>

            <h3 className="docs-h3">Mac</h3>
            <Steps>
              <li>
                Open <code>Bankai-mac.dmg</code> and drag Bankai into <strong>Applications</strong>.
              </li>
              <li>
                Open Bankai once. The beta is not yet notarized by Apple, so go to{' '}
                <strong>System Settings › Privacy &amp; Security › Open Anyway</strong>. On macOS 14 or older you can
                instead right-click Bankai and choose <strong>Open</strong>.
              </li>
              <li>Sign in. Bankai lives in the menu bar when its window is closed.</li>
            </Steps>
            <p className="docs-muted docs-small">{MAC_BETA_NOTE}</p>

            <h3 className="docs-h3">Updates</h3>
            <p>
              Both versions update themselves. Updates download in the background and install when Bankai is idle in
              the tray or menu bar, so a running build is never interrupted. To update straight away, choose{' '}
              <strong>Check for Updates…</strong> (the <strong>Help</strong> menu on Windows, the{' '}
              <strong>Bankai</strong> menu on a Mac). On a Mac, self-update needs Bankai in Applications on an
              administrator account; otherwise Check for Updates offers the new download.
            </p>
          </Section>

          <Section id="docker" kicker="set up" title="Configure Docker">
            <p>
              Bankai's own Jenkins, its build agents and deployment verification all run in Docker. You only need
              Docker if you want Bankai to run Jenkins for you. If you connect a Jenkins you already run, skip this.
            </p>

            <h3 className="docs-h3">Windows: installed for you</h3>
            <p>
              When you click <strong>Connect Jenkins</strong> and Docker Desktop is missing, Bankai installs it. Expect
              one Windows permission prompt and sometimes a restart; setup carries on after the restart. Bankai
              switches Docker to Linux containers and starts it when it is stopped.
            </p>
            <p>Docker Desktop on Windows needs WSL 2. If you would rather install it yourself first:</p>
            <Code title="powershell (administrator)">
              <span className="ldg-t-dim">&gt; </span>
              <span className="ldg-t-cmd">wsl --install</span>
              {'\n'}
              <span className="ldg-t-dim">&gt; </span>
              <span className="ldg-t-cmd">winget install Docker.DockerDesktop</span>
              {'\n'}
              <span className="ldg-t-dim"># restart, open Docker Desktop once, then return to Bankai</span>
            </Code>

            <h3 className="docs-h3">Mac: install Docker Desktop first</h3>
            <p>
              Bankai does not install Docker on a Mac. Install{' '}
              <a href="https://www.docker.com/products/docker-desktop/" target="_blank" rel="noreferrer">
                Docker Desktop
              </a>{' '}
              (the Jenkins page links to it when Docker is missing). Bankai then finds the <code>docker</code> CLI in{' '}
              <code>~/.docker/bin</code>, <code>/usr/local/bin</code>, <code>/opt/homebrew/bin</code> or inside
              Docker.app, and starts Docker Desktop when it is stopped.
            </p>
            <Note>
              On Apple Silicon, pull-request images build for the Mac's own ARM processor. To build Intel/AMD images
              for servers that run them, set <code>BANKAI_IMAGE_PLATFORM=linux/amd64</code> before Bankai first
              connects Jenkins. An app opened from Finder only sees it after the command below and a restart of
              Bankai.
            </Note>
            <Code title="terminal">
              <span className="ldg-t-dim">$ </span>
              <span className="ldg-t-cmd">launchctl setenv BANKAI_IMAGE_PLATFORM linux/amd64</span>
            </Code>

            <h3 className="docs-h3">Check that Docker is ready</h3>
            <Code title="terminal">
              <span className="ldg-t-dim">$ </span>
              <span className="ldg-t-cmd">docker info --format '{'{{.OSType}}'}'</span>
              {'\n'}
              <span className="ldg-t-ok">linux</span>
            </Code>
            <p>
              Keep Docker running while Bankai monitors builds. Bankai's Jenkins comes back by itself after Docker or
              the computer restarts.
            </p>
          </Section>

          <Section id="jenkins" kicker="set up" title="Configure Jenkins">
            <p>
              Open a project in Bankai Desktop and go to its <strong>Jenkins</strong> page. Click{' '}
              <strong>Connect Jenkins</strong>. There are two ways it can go.
            </p>

            <div className="docs-options">
              <div className="docs-option">
                <p className="docs-option-tag">option a · recommended</p>
                <h3 className="docs-h3 docs-h3-flush">Bankai runs Jenkins for you</h3>
                <p>
                  Leave the Jenkins address empty. Bankai checks Docker, then starts a managed Jenkins controller in a
                  container bound to <code>127.0.0.1</code> on the first free port from <code>8085</code> up. Setup
                  installs the required plugins, the Bankai credentials plugin, and local agents for pull-request
                  checks and verification.
                </p>
              </div>
              <div className="docs-option">
                <p className="docs-option-tag">option b</p>
                <h3 className="docs-h3 docs-h3-flush">Use the Jenkins you already run</h3>
                <p>
                  Enter its address, or let Bankai find one on <code>localhost:8080</code>, <code>8081</code> or{' '}
                  <code>8090</code>. Bankai opens that Jenkins' sign-in page, you sign in as usual, and Bankai creates
                  its own access token. No API tokens to copy.
                </p>
              </div>
            </div>

            <Code title="Bankai Desktop · Connect Jenkins">
              <span className="ldg-t-ok">✓</span>
              <span className="ldg-t-text"> Docker ready</span>
              {'\n'}
              <span className="ldg-t-ok">✓</span>
              <span className="ldg-t-text"> Jenkins running on this computer</span>
              {'\n'}
              <span className="ldg-t-ok">✓</span>
              <span className="ldg-t-text"> Build agents online</span>
              {'\n'}
              <span className="ldg-t-ok">✓</span>
              <span className="ldg-t-text"> Pipeline for acme/payments-api</span>
              {'\n'}
              <span className="ldg-ci-running">◌</span>
              <span className="ldg-t-text"> Waiting for the first fix pull request</span>
            </Code>

            <h3 className="docs-h3">Signing in to Bankai's Jenkins yourself</h3>
            <p>
              When Bankai runs Jenkins for you, the Jenkins page shows its address, username and password. The
              password stays hidden until you click <strong>Show</strong>; <strong>Copy</strong> clears your clipboard
              after a minute; <strong>Open in browser</strong> opens Jenkins in your usual browser. Jenkins also opens
              inside Bankai in its own pane, already signed in, with a session separate from Bankai's.
            </p>
            <Note kind="warn">
              Don't change the managed Jenkins password inside Jenkins. Bankai keeps it encrypted on this computer and
              can no longer sign in if it changes.
            </Note>

            <h3 className="docs-h3">Requirements for your own Jenkins</h3>
            <ul className="docs-list">
              <li>
                Plugins: <strong>Folders</strong>, <strong>Credentials</strong>, <strong>Git</strong> and{' '}
                <strong>Pipeline</strong>.
              </li>
              <li>
                The account you sign in with can create and configure jobs and manage credentials in the Bankai
                folder. Restrict write access to that folder to trusted administrators.
              </li>
              <li>
                Pull-request builds run on isolated agents with no deployment secrets and no controller access. Use
                the approved Jenkinsfile to select that agent.
              </li>
              <li>
                Jenkins without a sign-in page Bankai can open? Create an API token under your Jenkins user settings
                and paste it on the Jenkins page instead.
              </li>
              <li>
                Jenkins addresses must use HTTPS, except <code>localhost</code>.
              </li>
            </ul>

            <h3 className="docs-h3">Private repositories</h3>
            <p>
              Bankai needs checkout access once. The repository owner approves the Bankai GitHub App installation;
              Bankai Desktop then fetches a short-lived, read-only token scoped to that one repository before each
              build. If Jenkins waits beyond the token's lifetime, retry the build from Bankai to get a fresh one.
            </p>
          </Section>

          <Section id="jenkinsfile" kicker="set up" title="The Jenkinsfile">
            <p>
              Jenkins builds what the repository's <code>Jenkinsfile</code> on its default branch says. If there is
              none, Bankai offers to write one.
            </p>
            <Steps>
              <li>
                Bankai inspects the repository's manifests and existing CI files and lists the build and test
                commands it found.
              </li>
              <li>
                You review and edit the complete draft in Bankai. It contains no deployment steps and no credentials.
              </li>
              <li>
                Accepting opens a pull request that adds only <code>Jenkinsfile</code>. Bankai will not merge it:
                review and merge it before enabling checks.
              </li>
            </Steps>
            <Code title="Jenkinsfile (simplified draft for a Node repo)">
              <span className="ldg-t-cmd">pipeline</span>
              <span className="ldg-t-text"> {'{'}</span>
              {'\n'}
              <span className="ldg-t-text">{'  agent any'}</span>
              {'\n'}
              <span className="ldg-t-text">{'  stages {'}</span>
              {'\n'}
              <span className="ldg-t-text">{"    stage('Checkout') { steps { checkout scm } }"}</span>
              {'\n'}
              <span className="ldg-t-text">{"    stage('Install')  { steps { sh 'npm ci' } }"}</span>
              {'\n'}
              <span className="ldg-t-text">{"    stage('Test')     { steps { sh 'npm test' } }"}</span>
              {'\n'}
              <span className="ldg-t-text">{'  }'}</span>
              {'\n'}
              <span className="ldg-t-text">{'}'}</span>
            </Code>
            <p>
              Bankai manages one pipeline per repository. Each fix pull request gets its own job, reused across
              commits. Fork pull requests, stale heads and pull requests that change the root Jenkinsfile are held for
              review instead of built.
            </p>
          </Section>

          <Section id="ci-provider" kicker="set up" title="Choose a CI provider">
            <p>
              In the project's <strong>Settings › Verification</strong>, an editor or admin picks how fix pull
              requests are verified. An unconfigured or pending provider is never reported as passing.
            </p>
            <div className="docs-table-wrap">
              <table className="docs-table">
                <thead>
                  <tr>
                    <th scope="col">Provider</th>
                    <th scope="col">Where builds run</th>
                    <th scope="col">Setup</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <strong>Jenkins</strong>
                    </td>
                    <td>Your computer, through Bankai Desktop</td>
                    <td>
                      <a href="#jenkins">Connect Jenkins</a> in Desktop. Keep Desktop open while builds are monitored.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <strong>Hosted CI</strong>
                    </td>
                    <td>GitHub Actions</td>
                    <td>
                      Bankai drafts a workflow from the repository's manifests, shows it in full, and opens a setup
                      pull request for you to merge.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <strong>No CI</strong>
                    </td>
                    <td className="docs-muted">-</td>
                    <td>Fix pull requests open without a build result. Review them as usual.</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </Section>

          <Section id="deployment" kicker="set up" title="Deployment verification">
            <p>
              A passing build proves the code compiles and the tests pass. Deployment verification goes one step
              further: after CI passes, Bankai deploys the exact build artifact to a temporary, isolated environment
              and checks the live service, so a fix is only marked done when the running build matches the reviewed
              commit.
            </p>
            <p>
              Turn it on from the project's Jenkins page: enable <strong>Run deployment verification
              automatically</strong>, give a non-production environment name, and enter the app's container port
              (default <code>8080</code>). The repository needs a root <code>Dockerfile</code>, and the container must
              serve HTTP on that port with these endpoints:
            </p>
            <div className="docs-table-wrap">
              <table className="docs-table">
                <thead>
                  <tr>
                    <th scope="col">Endpoint</th>
                    <th scope="col">Must return</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <code>GET /version</code>
                    </td>
                    <td>The full Git commit SHA the image was built from</td>
                  </tr>
                  <tr>
                    <td>
                      <code>GET /ready</code>
                    </td>
                    <td>
                      <code>ready</code>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>GET /smoke</code>
                    </td>
                    <td>
                      <code>ok</code>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p>
              You do not install Kubernetes. On local Jenkins, Bankai Desktop starts a verification agent in Docker.
              Each run creates a single-use <code>kind</code> cluster, loads the image, deploys it to a generated
              namespace, checks the three endpoints over a loopback port-forward, archives{' '}
              <code>bankai-verification.json</code>, and deletes the cluster. The pod gets no service-account token,
              drops Linux capabilities and cannot escalate privileges.
            </p>
            <Note kind="warn">
              Self-hosted Jenkins must provide a <code>trusted-docker</code> cloud that provisions isolated workers.
              Bankai never runs verification on the Jenkins controller or its built-in node. Use synthetic test data,
              never production data.
            </Note>
          </Section>

          <Section id="integrations" kicker="set up" title="GitHub and Jira">
            <h3 className="docs-h3 docs-h3-flush">GitHub</h3>
            <p>
              Connect your GitHub account from the project or account settings, then pick the repository. Bankai uses
              it to scan pinned commits, create remediation branches and open pull requests. Signed webhooks queue
              rescans on default-branch pushes and pull-request updates. Pull-request scan results stay separate from
              your baseline findings.
            </p>
            <h3 className="docs-h3">Jira Cloud</h3>
            <p>
              In the project's <strong>Settings</strong>, authorize Jira with Atlassian sign-in and choose a site and
              project, or paste an{' '}
              <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noreferrer">
                Atlassian API token
              </a>{' '}
              instead. Existing Jira issues can be imported as findings, so legacy backlogs enter the same flow.
            </p>
          </Section>

          {/* ---------------- how it works ---------------- */}

          <Section id="intake" kicker="how it works" title="Intake and scanning">
            <p>Findings reach Bankai three ways, and all of them normalize into one finding shape.</p>
            <ul className="docs-list">
              <li>
                <strong>Repository scans.</strong> Bankai scans a pinned commit with Trivy, Semgrep, Gitleaks and OSV
                Scanner, plus Bandit, <code>npm audit</code> and <code>pip-audit</code> where they apply. Every finding
                keeps its provenance: scanner, commit, file and line.
              </li>
              <li>
                <strong>CSV upload.</strong> Export from any scanner and upload on <em>Report Intake</em>. Column-name
                aliasing maps vendor headers (severity, CVSS, CWE, component, CVEs, affected and fixed versions) onto
                Bankai's fields.
              </li>
              <li>
                <strong>Jira import.</strong> Pull existing Jira issues in as findings.
              </li>
            </ul>
          </Section>

          <Section id="triage" kicker="how it works" title="Triage and SLAs">
            <p>
              Every finding is fingerprinted, so a repeat scan doesn't re-flag what you already know about. Each scan
              is classified into deltas:
            </p>
            <div className="ldg-delta-chips docs-chips">
              <span className="ldg-chip ldg-chip-new">New</span>
              <span className="ldg-chip ldg-chip-changed">Changed</span>
              <span className="ldg-chip ldg-chip-resolved">Resolved</span>
            </div>
            <p>
              Each project sets an SLA in days per severity (Critical, High, Medium, Low). Every finding and ticket
              carries a computed status: <strong>On track</strong>, <strong>Approaching</strong> (inside the last 20%
              of the window) or <strong>Missed</strong>.
            </p>
          </Section>

          <Section id="tickets" kicker="how it works" title="Tickets and Jira sync">
            <p>
              Promote findings into tickets with a project-scoped, sequential key such as <code>BNK-114</code>. With
              Jira connected, tickets are pushed as real issues and kept in sync both ways: transitions mirror ticket
              and pull-request state (<code>To Do → In Progress → In Review → Done</code>), and Bankai posts
              remediation updates and evidence as Jira comments.
            </p>
          </Section>

          <Section id="fixes" kicker="how it works" title="Fix pull requests">
            <p>When you assign a ticket for remediation, Bankai:</p>
            <Steps>
              <li>
                Creates a remediation branch, <code>bankai/fix-&lt;ticket&gt;</code>, from the exact scanned commit.
              </li>
              <li>
                Hands the finding to <strong>Kido</strong>, Bankai's fix agent. Kido can change code, manifests and
                tests together, checks its own work, and writes the pull-request description. Simple dependency bumps
                are applied deterministically, without a model.
              </li>
              <li>
                Validates the change: it must apply cleanly to that commit, touch no CI pipeline file, and pass Kido's
                test-integrity checks. Anything else is rejected.
              </li>
              <li>Commits the change, opens the pull request, and transitions the linked Jira issue.</li>
            </Steps>
            <Code title="activity · BNK-114">
              <span className="ldg-t-dim">branch </span>
              <span className="ldg-t-text">bankai/fix-bnk-114</span>
              {'\n'}
              <span className="ldg-t-dim">kido   </span>
              <span className="ldg-t-text">3 files changed, checks passed, self-review approved</span>
              {'\n'}
              <span className="ldg-t-dim">bankai </span>
              <span className="ldg-t-text">applies to 9f3c2e1, no pipeline files touched</span>
              {'\n'}
              <span className="ldg-t-ok">✓</span>
              <span className="ldg-t-text"> PR #87 opened, jira SEC-2031 transitioned</span>
            </Code>
            <p>
              If a fix genuinely needs a pipeline change, Bankai opens a separate <code>bankai/setup-*</code> pull
              request for a human to merge, rather than editing CI inside a fix.
            </p>
          </Section>

          <Section id="verification" kicker="how it works" title="Verification and retries">
            <p>
              With Jenkins connected, Bankai Desktop claims each queued fix pull request, creates a pinned checkout
              job, builds the exact commit, and reports progress and results back to Bankai. The result appears on
              the pull request as a GitHub check.
            </p>
            <Code title="jenkins · PR #87">
              <span className="ldg-t-crit">✗</span>
              <span className="ldg-t-text"> jenkins #31 failed: test_parse_header</span>
              {'\n'}
              <span className="ldg-t-dim">  kido read the redacted build log, pushed a targeted fix</span>
              {'\n'}
              <span className="ldg-t-ok">✓</span>
              <span className="ldg-t-text"> jenkins #32 passed</span>
              {'\n'}
              <span className="ldg-t-ok">✓</span>
              <span className="ldg-t-text"> deployment verified: /version matches 4be0a17</span>
              {'\n'}
              <span className="ldg-ci-running">◌</span>
              <span className="ldg-t-text"> waiting for your review</span>
            </Code>
            <ul className="docs-list">
              <li>
                A clear build or test failure can trigger <strong>at most two</strong> targeted retry commits on the
                same pull request. Kido works from a bounded, redacted failure log.
              </li>
              <li>
                Setup failures, ambiguous output, commit mismatches and exhausted retries come back to you instead of
                being retried.
              </li>
              <li>Builds delayed by GitHub rate limits are waited out, not reported as failures.</li>
              <li>
                Review and merge in GitHub as usual. The ticket is completed once the pull request is merged.
              </li>
            </ul>
          </Section>

          <Section id="security" kicker="how it works" title="Security and data">
            <ul className="docs-list">
              <li>
                <strong>Bankai never merges.</strong> Every remediation pull request is reviewed and merged by a person.
              </li>
              <li>
                <strong>Jenkins credentials stay on your computer,</strong> encrypted with the operating system's
                credential store (Windows secure storage or the macOS Keychain). They are never sent to Bankai's
                servers.
              </li>
              <li>
                <strong>Jenkins stays private.</strong> Desktop talks to Jenkins locally; nothing has to be exposed to
                the internet. The Jenkins window has its own session and blocks cross-origin navigation.
              </li>
              <li>
                <strong>Least-privilege GitHub access.</strong> Checkouts use short-lived, repository-scoped,
                read-only tokens.
              </li>
              <li>
                <strong>Secrets at rest are encrypted.</strong> Jira tokens, GitHub tokens and webhook secrets are
                encrypted before storage; webhooks are HMAC-verified.
              </li>
              <li>
                <strong>Roles and audit.</strong> Owner, Admin, Editor and Viewer roles are enforced by Postgres
                row-level security and checked again in every API route. Every state change lands in the project's
                activity log.
              </li>
            </ul>
          </Section>

          {/* ---------------- reference ---------------- */}

          <Section id="self-host" kicker="reference" title="Self-host Bankai">
            <p>
              The whole platform is open source under the MIT License: API, worker, frontend and database migrations.
              You need Docker, a Supabase project with the migrations from <code>supabase/migrations/</code> applied,
              Redis, an Arcjet key and an OpenRouter key.
            </p>
            <Code title="self-host">
              <span className="ldg-t-dim">$ </span>
              <span className="ldg-t-cmd">git clone {REPO}.git</span>
              {'\n'}
              <span className="ldg-t-dim">$ </span>
              <span className="ldg-t-cmd">cd bankai-security-remediation-platform</span>
              {'\n'}
              <span className="ldg-t-dim">$ </span>
              <span className="ldg-t-cmd">cp backend/.env.example backend/.env</span>
              <span className="ldg-t-dim">   # fill in Supabase, Arcjet, OpenRouter, GitHub OAuth</span>
              {'\n'}
              <span className="ldg-t-dim">$ </span>
              <span className="ldg-t-cmd">docker compose up --build</span>
              {'\n'}
              <span className="ldg-t-ok">✓</span>
              <span className="ldg-t-dim"> frontend on :8080, api behind /api</span>
            </Code>
            <p>
              Run the background worker as its own process (<code>npm run worker</code> in <code>backend/</code>);
              scans, fixes and CI dispatch need it. Every environment variable is listed, with defaults, in the{' '}
              <a href={`${REPO}#environment-variables`} target="_blank" rel="noreferrer">
                README
              </a>
              .
            </p>
          </Section>

          <Section id="troubleshooting" kicker="reference" title="Troubleshooting">
            <dl className="docs-faq">
              <dt>Connect Jenkins says Docker is missing or not running.</dt>
              <dd>
                On Windows, click the install button and accept the permission prompt; restart if asked. On a Mac,
                install Docker Desktop, open it once, then click Connect again.
              </dd>
              <dt>“No free local port between 8085 and 8134 for Jenkins.”</dt>
              <dd>Close the app using those ports, then click Connect again.</dd>
              <dt>Bankai can no longer sign in to its Jenkins.</dt>
              <dd>
                The managed password was probably changed inside Jenkins. Set it back to the one shown on the Jenkins
                page.
              </dd>
              <dt>A fix pull request shows no build.</dt>
              <dd>
                Check that the project's CI provider is set, that the Jenkinsfile pull request was merged, and that
                Bankai Desktop is open with Docker running. Fork pull requests and pull requests that change the
                Jenkinsfile are held for review.
              </dd>
              <dt>A private repository fails to check out.</dt>
              <dd>
                Make sure the repository owner approved the Bankai GitHub App. If the build sat in the queue for a
                long time, retry it from Bankai to get a fresh token.
              </dd>
              <dt>Deployment verification fails on an Apple Silicon Mac.</dt>
              <dd>
                Local verification needs images built for the Mac's own CPU. Unset{' '}
                <code>BANKAI_IMAGE_PLATFORM</code> unless you are building for Intel/AMD servers.
              </dd>
              <dt>Something else broke.</dt>
              <dd>
                Use <strong>Help › Report an Issue</strong> in Bankai Desktop, or open an issue on{' '}
                <a href={`${REPO}/issues`} target="_blank" rel="noreferrer">
                  GitHub
                </a>
                .
              </dd>
            </dl>
          </Section>

          <div className="docs-end">
            <p className="docs-end-title">Ready to run the loop?</p>
            <div className="docs-downloads">
              <Link to="/signup" className="ldg-btn-primary">
                Get started
              </Link>
              <a href={`${REPO}`} target="_blank" rel="noreferrer" className="ldg-btn-secondary">
                View the source
              </a>
            </div>
          </div>
        </main>
      </div>

      <LandingFooter />
    </div>
  );
}
