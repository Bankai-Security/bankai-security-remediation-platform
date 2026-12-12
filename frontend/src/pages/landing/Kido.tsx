import { motion, useReducedMotion } from 'framer-motion';
import { enterBlur, enterFade, viewportOnce } from '../../lib/animations';

type Tone = 'cmd' | 'dim' | 'ok' | 'crit' | 'text';

// One Kido run, including a failed Jenkins build that Kido reads and fixes.
const RUN: { text: string; tone: Tone }[][] = [
  [{ text: '▸ kido run', tone: 'cmd' }, { text: '     BNK-114 @ 9f3c2e1', tone: 'dim' }],
  [{ text: '  edit api/src/db/query.ts', tone: 'text' }],
  [{ text: '  edit api/src/db/query.test.ts', tone: 'text' }],
  [{ text: '  edit package-lock.json', tone: 'text' }],
  [{ text: '  checks', tone: 'text' }, { text: '      ✓ typecheck ✓ tests ✓ integrity', tone: 'ok' }],
  [{ text: '  review', tone: 'text' }, { text: '      ✓ approve', tone: 'ok' }, { text: '  pr description written', tone: 'dim' }],
  [{ text: '▸ jenkins #31', tone: 'cmd' }, { text: '   ✗ integration-test failed', tone: 'crit' }],
  [{ text: '▸ kido retry', tone: 'cmd' }, { text: '   reads build log, fixes fixture', tone: 'dim' }],
  [{ text: '▸ jenkins #32', tone: 'cmd' }, { text: '   ✓ passed, deploy verified', tone: 'ok' }],
];

const POINTS = [
  {
    title: 'Fixes across files',
    detail: 'Code, manifests, lockfiles and tests in one change set, worked out from the exact commit that was scanned.',
  },
  {
    title: 'Checks its own work',
    detail: 'Type checks, tests and a self-review before anything is proposed. Test-integrity checks reject a fix that weakens a test.',
  },
  {
    title: 'Learns from the build',
    detail: 'When Jenkins fails, Kido reads the build output and tries again on the same pull request.',
  },
  {
    title: 'Bankai keeps the keys',
    detail: 'Kido never commits or pushes. Bankai checks the change applies to that commit and leaves CI pipeline files alone, then commits it.',
  },
];

export default function Kido() {
  const reduceMotion = useReducedMotion();
  const enter = reduceMotion ? enterFade : enterBlur;

  return (
    <section className="ldg-section ldg-kido" id="kido">
      <motion.div
        className="ldg-kido-copy"
        variants={enter}
        initial="hidden"
        whileInView="visible"
        viewport={viewportOnce}
      >
        <p className="ldg-kicker">kido by bankai</p>
        <h2 className="ldg-h2">Meet Kido, Bankai's fix agent.</h2>
        <p className="ldg-section-sub">
          Kido is the part of Bankai that writes the fix. It clones your repository at the scanned
          commit, changes what needs changing, proves it works, and hands Bankai a pull request
          ready for your review.
        </p>
        <dl className="ldg-kido-points">
          {POINTS.map((point) => (
            <div key={point.title} className="ldg-kido-point">
              <dt>{point.title}</dt>
              <dd>{point.detail}</dd>
            </div>
          ))}
        </dl>
      </motion.div>

      <motion.div
        className="ldg-kido-terminal"
        variants={enter}
        initial="hidden"
        whileInView="visible"
        viewport={viewportOnce}
        custom={1}
      >
        <div
          className="ldg-terminal"
          role="img"
          aria-label="Example Kido run: Kido edits three files for ticket BNK-114, its checks and self-review pass, a Jenkins build fails, Kido reads the build log and retries, and the next build passes with the deployment verified."
        >
          <div className="ldg-terminal-bar" aria-hidden="true">
            <span className="ldg-terminal-dot" />
            <span className="ldg-terminal-dot" />
            <span className="ldg-terminal-dot" />
            <span className="ldg-terminal-title">kido</span>
          </div>
          <pre className="ldg-terminal-body" aria-hidden="true">
            {RUN.map((line, lineIndex) => (
              <span key={lineIndex} className="ldg-terminal-line">
                {line.map((segment, segmentIndex) => (
                  <span key={segmentIndex} className={`ldg-t-${segment.tone}`}>
                    {segment.text}
                  </span>
                ))}
                {'\n'}
              </span>
            ))}
          </pre>
        </div>
      </motion.div>
    </section>
  );
}
