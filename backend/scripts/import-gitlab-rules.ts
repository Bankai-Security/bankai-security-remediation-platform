// Copies the openly licensed Semgrep rules out of a checkout of GitLab's sast-rules into semgrep-rules/.
//
//   git clone https://gitlab.com/gitlab-org/security-products/sast-rules.git <folder>
//   npx tsx scripts/import-gitlab-rules.ts <folder>
//
// A rule's name is its file name, and the folder is part of the name Semgrep reports. Both are part of stored
// fingerprints, so do not move or rename rules.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const source = process.argv[2];
if (!source) throw new Error("Give the folder that holds GitLab's sast-rules.");
const target = join(dirname(fileURLToPath(import.meta.url)), "..", "semgrep-rules");

// Only these folders. `c` is GPL, `rules/lgpl-cc` forbids selling, and `rules/gitlab` is under GitLab's paid licence
// even where a file's own header says MIT.
const SETS = [
  { to: "gitlab", from: ["csharp", "go", "java", "javascript", "python", "scala"], licence: /^# License: (License: )?(MIT \(c\) GitLab Inc\.|Apache 2\.0 \(c\) gosec)$/m, text: "LICENSE" },
  { to: "gitlab-lgpl", from: ["rules/lgpl/java", "rules/lgpl/javascript", "rules/lgpl/kotlin"], licence: /^# License: GNU Lesser General Public License v3\.0$/m, text: "rules/lgpl/LICENSE" },
];

for (const { to, from, licence, text } of SETS) {
  const folder = join(target, to);
  mkdirSync(folder, { recursive: true });
  for (const name of readdirSync(folder)) if (name.endsWith(".yml")) rmSync(join(folder, name));
  const seen = new Set<string>();
  for (const part of from) {
    for (const file of readdirSync(join(source, part), { recursive: true }).map(String)) {
      if (!/(^|[\\/])rule-[^\\/]+\.yml$/.test(file)) continue;
      const rule = readFileSync(join(source, part, file), "utf8").replaceAll("\r\n", "\n");
      if (!licence.test(rule)) throw new Error(`${part}/${file} has another licence.`);
      const id = /^\s*-\s+id:\s*["']?([\w.-]+)/m.exec(rule)?.[1];
      if (!id || seen.has(id)) throw new Error(`${part}/${file} has no name of its own.`);
      seen.add(id);
      writeFileSync(join(folder, `${id}.yml`), rule);
    }
  }
  copyFileSync(join(source, text), join(folder, "LICENSE"));
  console.log(`${to}: ${seen.size} rules`);
}
console.log(`From commit ${execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()}. Update it in semgrep-rules/README.md.`);
