/** Recover the actual job for a saved build, including legacy multibranch children. */
export function resumedJobUrl(selected: string, saved: string): string | null {
  try {
    const scope = new URL(selected);
    const build = new URL(saved);
    if (scope.origin !== build.origin || build.username || build.password || build.search || build.hash) return null;
    const prefix = scope.pathname.replace(/\/+$/, "") + "/";
    if (!build.pathname.startsWith(prefix)) return null;
    const rest = build.pathname.slice(prefix.length);
    if (!/^(?:job\/[^/]+\/)*[1-9]\d*\/?$/.test(rest)) return null;
    build.pathname = build.pathname.replace(/\d+\/?$/, "");
    return build.href;
  } catch { return null; }
}
