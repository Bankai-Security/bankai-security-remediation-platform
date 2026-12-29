// What makes a scanner stop reporting something without the code being fixed.
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

// Semgrep's and Bandit's path lists are not here: a file they leave out is missing from the files they read.
const SILENCERS: Record<string, { inline?: RegExp; files?: RegExp }> = {
  semgrep: { inline: /nosem/gi },
  bandit: { inline: /nosec/gi, files: /(^|\/)\.bandit$/ },
  gitleaks: { inline: /gitleaks:allow/gi, files: /(^|\/)(\.gitleaksignore|\.?gitleaks\.toml)$/ },
  trivy: { inline: /(trivy|tfsec):ignore/gi, files: /(^|\/)(\.trivyignore(\.ya?ml)?|trivy(-secret)?\.ya?ml)$/ },
  osv: { files: /(^|\/)osv-scanner\.toml$/ },
  "npm-audit": { files: /(^|\/)\.npmrc$/ },
};
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const FILES_AT_ONCE = 16;

export interface Silencers {
  /** Per scanner and file, how many comments tell the scanner to ignore code. */
  comments: Record<string, Record<string, number>>;
  /** Per scanner, a hash of the repository's files that tell it what to ignore. Missing when there are none. */
  settings: Record<string, string>;
}

export async function readSilencers(root: string, files: string[]): Promise<Silencers> {
  const comments: Silencers["comments"] = {};
  const settings: Record<string, string[]> = {};
  const queue = [...files];
  const work = async () => {
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      const path = join(root, file);
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile() || info.size > MAX_FILE_BYTES) continue;
      const text = (await readFile(path)).toString("latin1");
      for (const [scanner, silencer] of Object.entries(SILENCERS)) {
        const count = silencer.inline ? text.match(silencer.inline)?.length ?? 0 : 0;
        if (count) (comments[scanner] ??= {})[file.toLowerCase()] = count;
        if (silencer.files?.test(file)) (settings[scanner] ??= []).push(`${file}\0${text}`);
      }
    }
  };
  await Promise.all(Array.from({ length: FILES_AT_ONCE }, work));
  return { comments, settings: Object.fromEntries(Object.entries(settings).map(([scanner, texts]) => [scanner, createHash("sha256").update(texts.sort().join("\0")).digest("hex").slice(0, 16)])) };
}
