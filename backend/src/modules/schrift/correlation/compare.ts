// Compares two tests of the same thing. It refuses when they did not test the same, and never says that something is fixed.

/** One tool's test of one app. Everything in `scope` has to be known and equal, or a difference could come from the test itself. */
export interface Observed {
  /** Null where the test did not record it. */
  scope: Record<string, string | null>;
  /** Whether it tried everything it set out to try. */
  complete: boolean;
  fingerprints: string[];
}

export type Comparison =
  | { comparable: false; reason: string }
  /** Null means that it cannot be told, because the other test was not complete. */
  | { comparable: true; added: string[] | null; missing: string[] | null; same: string[] };

export function compare(baseline: Observed, candidate: Observed): Comparison {
  const names = [...new Set([...Object.keys(baseline.scope), ...Object.keys(candidate.scope)])].sort();
  const unknown = names.filter((name) => baseline.scope[name] == null || candidate.scope[name] == null);
  const differs = names.filter((name) => !unknown.includes(name) && baseline.scope[name] !== candidate.scope[name]);
  const reason = [differs.length && `The two tests differ in ${differs.join(" and ")}.`, unknown.length && `At least one of the two tests did not record ${unknown.join(" and ")}.`].filter(Boolean).join(" ");
  if (reason) return { comparable: false, reason };
  const [before, after] = [new Set(baseline.fingerprints), new Set(candidate.fingerprints)];
  return {
    comparable: true,
    added: baseline.complete ? [...after].filter((item) => !before.has(item)) : null,
    missing: candidate.complete ? [...before].filter((item) => !after.has(item)) : null,
    same: [...after].filter((item) => before.has(item)),
  };
}
