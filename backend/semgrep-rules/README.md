# Semgrep rules

Bankai scans with these files instead of downloading rules, so every scan of the same code uses the same rules. The image build combines them into `rules.json` with `scripts/bundle-semgrep-rules.py`, because Semgrep opens separate files slowly.

| Folder | From | Licence |
|---|---|---|
| `bankai/` | Written for Bankai | The licence of this repository |
| `gitlab/` | [GitLab's sast-rules](https://gitlab.com/gitlab-org/security-products/sast-rules), partly based on gosec | MIT or Apache 2.0; each file says which. See `gitlab/LICENSE` and [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| `gitlab-lgpl/` | The same project's `rules/lgpl`, based on njsscan, mobsfscan and Find Security Bugs | LGPL 3.0. See `gitlab-lgpl/LICENSE` and `gitlab-lgpl/GPL-3.0.txt` |

GitLab's rules are unchanged copies from commit `33f1b38cd66c74655cf5b12fc0e3dec303804fb9` (2026-12-18). Only the file names differ. Do not edit them: write a rule in `bankai/` instead.

## Rules for this folder

- Do not rename or move a rule. Its reported name is `<folder>.<rule>`, which is part of stored fingerprints, so every finding of that rule would come back as new.
- A file holds one rule and has the rule's name.
- Add only rules whose licence allows use in a commercial service.

## Updating GitLab's rules

Run `scripts/import-gitlab-rules.ts` as its first lines describe. It takes only the folders above and stops at any other licence. Then update the commit here and compare the findings on a test repository.
