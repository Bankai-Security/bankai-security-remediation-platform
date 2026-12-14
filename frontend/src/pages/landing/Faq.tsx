import { useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { collapseOpen, enterBlur, enterFade, viewportOnce } from '../../lib/animations';

const QUESTIONS = [
  {
    q: 'Which scanners does Bankai work with?',
    a: 'Any scanner that exports CSV. Column aliasing normalizes differing vendor schemas (severity, CVSS, CWE, CVEs, affected and fixed versions) into one canonical finding shape. You can also run AI repo scans directly against a connected GitHub repository, or import existing Jira issues as findings.',
  },
  {
    q: 'What is Kido?',
    a: 'Kido is Bankai\'s fix agent, built into Bankai. It works from the exact commit that was scanned, can change several files at once (code, manifests, tests), runs checks and a self-review, and writes the pull request description. When a Jenkins build fails, Kido reads the build output and tries again. Kido never commits or pushes: Bankai validates every change and commits it.',
  },
  {
    q: 'Do I need Bankai Desktop?',
    a: 'Only to run CI, deployment and verification on Jenkins. Bankai Desktop sets up Docker and Jenkins on your computer, or connects to the Jenkins you already run. Scanning, triage, tickets and pull request review all work in the browser. It is available for Windows and, as a beta, for macOS; Linux is coming soon.',
  },
  {
    q: 'How are AI fixes reviewed?',
    a: 'Bankai creates a remediation branch and pull request. Your team reviews the diff and merges it manually in GitHub.',
  },
  {
    q: 'Can Bankai merge a generated fix?',
    a: 'No. Bankai prepares the branch and pull request; your team reviews and merges the change manually.',
  },
  {
    q: 'Do I need Jira?',
    a: 'No. Jira is optional per project. Without it, tickets live entirely in Bankai with the same SLA tracking and activity trail. With it, tickets become real Jira issues kept in sync bidirectionally.',
  },
  {
    q: 'What does Bankai do with my code?',
    a: 'Repo scans send bounded slices of source to the configured model provider, capped by configurable file-count and byte budgets. To write a fix, Kido clones the repository at the scanned commit and returns only the change; Bankai validates and commits it. Tokens and webhook secrets are encrypted at rest, sessions are httpOnly cookies, and every project is isolated by Postgres row-level security.',
  },
  {
    q: 'Can I self-host it?',
    a: 'Yes. The entire platform is MIT licensed: Express API, background worker, React frontend, and SQL migrations. A docker compose file runs the production-like stack locally with your own Supabase project and Redis.',
  },
];

function FaqItem({ q, a, index }: { q: string; a: string; index: number }) {
  const [open, setOpen] = useState(false);
  const reduceMotion = useReducedMotion();
  const panelId = `faq-panel-${index}`;
  const buttonId = `faq-button-${index}`;

  return (
    <div className="ldg-faq-item">
      <button
        type="button"
        id={buttonId}
        className="ldg-faq-question"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <span>{q}</span>
        <motion.span
          className="ldg-faq-chevron"
          animate={{ rotate: open ? 45 : 0 }}
          transition={reduceMotion ? { duration: 0 } : { duration: 0.2 }}
          aria-hidden="true"
        >
          <svg viewBox="0 0 16 16" width="16" height="16">
            <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            id={panelId}
            role="region"
            aria-labelledby={buttonId}
            className="ldg-faq-answer-wrap"
            variants={reduceMotion ? enterFade : collapseOpen}
            initial={reduceMotion ? 'hidden' : 'collapsed'}
            animate={reduceMotion ? 'visible' : 'open'}
            exit={reduceMotion ? 'hidden' : 'collapsed'}
          >
            <p className="ldg-faq-answer">{a}</p>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default function Faq() {
  const reduceMotion = useReducedMotion();
  const enter = reduceMotion ? enterFade : enterBlur;

  return (
    <section className="ldg-section ldg-faq" id="faq">
      <motion.h2
        className="ldg-h2"
        variants={enter}
        initial="hidden"
        whileInView="visible"
        viewport={viewportOnce}
      >
        Questions
      </motion.h2>
      <motion.div
        className="ldg-faq-list"
        variants={enter}
        initial="hidden"
        whileInView="visible"
        viewport={viewportOnce}
      >
        {QUESTIONS.map((item, index) => (
          <FaqItem key={item.q} q={item.q} a={item.a} index={index} />
        ))}
      </motion.div>
    </section>
  );
}
