import { motion, useReducedMotion } from 'framer-motion';
import { enterBlur, enterFade, tapScale, viewportOnce } from '../../lib/animations';
import { desktopDeepLink, desktopDownloadHref, MAC_BETA_NOTE, visitorDesktopPlatform, type DesktopPlatform } from '../../lib/desktop-download';
import { AppleGlyph, WindowsGlyph } from './BrandMarks';

const DOWNLOADS: Record<DesktopPlatform, { label: string; Glyph: typeof WindowsGlyph }> = {
  windows: { label: 'Download for Windows', Glyph: WindowsGlyph },
  mac: { label: 'Download for Mac', Glyph: AppleGlyph },
};

// Mirrors the setup checklist Bankai Desktop shows when it connects Jenkins.
const SETUP = [
  { label: 'Docker ready', state: 'ok' },
  { label: 'Jenkins running on this computer', state: 'ok' },
  { label: 'Build agents online', state: 'ok' },
  { label: 'Pipeline for acme/payments-api', state: 'ok' },
  { label: 'Verifying PR #87 deployment', state: 'run' },
] as const;

export default function Desktop() {
  const reduceMotion = useReducedMotion();
  const enter = reduceMotion ? enterFade : enterBlur;
  // The visitor's own platform is the primary button; the other one sits beside it.
  const primary = visitorDesktopPlatform();
  const secondary: DesktopPlatform = primary === 'mac' ? 'windows' : 'mac';
  const Primary = DOWNLOADS[primary];
  const Secondary = DOWNLOADS[secondary];

  return (
    <section className="ldg-section ldg-desktop" id="desktop">
      <motion.div
        className="ldg-desktop-copy"
        variants={enter}
        initial="hidden"
        whileInView="visible"
        viewport={viewportOnce}
      >
        <p className="ldg-kicker">bankai desktop</p>
        <h2 className="ldg-h2">Your CI, verified on your machine.</h2>
        <p className="ldg-section-sub">
          Bankai Desktop sets up Docker and Jenkins on your computer with one click, or signs in
          to the Jenkins you already run. Every fix pull request is built and tested there, and
          its deployment verified when you turn that on. Logins stay in your system's credential
          store, and the app keeps itself up to date.
        </p>

        <div className="ldg-desktop-actions">
          <motion.span whileTap={reduceMotion ? undefined : tapScale} className="ldg-inline-block">
            <a href={desktopDownloadHref('landing', undefined, primary)} className="ldg-btn-primary">
              <Primary.Glyph />
              {Primary.label}
            </a>
          </motion.span>
          <motion.span whileTap={reduceMotion ? undefined : tapScale} className="ldg-inline-block">
            <a href={desktopDownloadHref('landing', undefined, secondary)} className="ldg-btn-secondary">
              <Secondary.Glyph />
              {Secondary.label}
            </a>
          </motion.span>
          <a href={desktopDeepLink()} className="ldg-desktop-open">
            Already installed? Open Bankai Desktop
          </a>
        </div>
        <p className="ldg-desktop-platforms">
          <span>Windows 10 and 11, 64-bit</span>
          <span>macOS 11 or later, Apple Silicon and Intel</span>
          <span className="ldg-chip ldg-chip-soon">Linux coming soon</span>
        </p>
        <p className="ldg-desktop-mac-note">{MAC_BETA_NOTE}</p>
      </motion.div>

      <motion.div
        className="ldg-desktop-visual"
        variants={enter}
        initial="hidden"
        whileInView="visible"
        viewport={viewportOnce}
        custom={1}
      >
        <div className="ldg-desktop-window">
          <div className="ldg-terminal-bar" aria-hidden="true">
            <span className="ldg-terminal-dot" />
            <span className="ldg-terminal-dot" />
            <span className="ldg-terminal-dot" />
            <span className="ldg-terminal-title">Bankai Desktop · Jenkins</span>
          </div>
          <ol className="ldg-desktop-checklist" aria-label="Example Bankai Desktop setup">
            {SETUP.map((step) => (
              <li key={step.label} className="ldg-desktop-check">
                <span className={step.state === 'ok' ? 'ldg-t-ok' : 'ldg-ci-running'} aria-hidden="true">
                  {step.state === 'ok' ? '✓' : '◌'}
                </span>
                <span>{step.label}</span>
                <span className="ldg-visually-hidden">{step.state === 'ok' ? ' (done)' : ' (in progress)'}</span>
              </li>
            ))}
          </ol>
        </div>
      </motion.div>
    </section>
  );
}
