// Compares two tests of the same thing. It refuses when they did not test the same, and never says that something is fixed.

/** One tool's test of one app. Everything in `scope` has to be equal, or a difference could come from the test itself. */
export interface Observed {
  scope: Record<string, string>;
  /** Whether it tried everything it set out to try. */
  complete: boolean;
  fingerprints: string[];
}

export type Comparison =
  | { comparable: false; reason: string }
  /** Null means that it cannot be told, because the other test was not complete. */
  | { comparable: true; added: string[] | null; missing: string[] | null; same: string[] };

export function compare(baseline: Observed, candidate: Observed): Comparison {
  const differs = [...new Set([...Object.keys(baseline.scope), ...Object.keys(candidate.scope)])].filter((name) => baseline.scope[name] !== candidate.scope[name]).sort();
  if (differs.length) return { comparable: false, reason: `The two tests differ in ${differs.join(", ")}.` };
  const [before, after] = [new Set(baseline.fingerprints), new Set(candidate.fingerprints)];
  return {
    comparable: true,
    added: baseline.complete ? [...after].filter((item) => !before.has(item)) : null,
    missing: candidate.complete ? [...before].filter((item) => !after.has(item)) : null,
    same: [...after].filter((item) => before.has(item)),
  };
}
