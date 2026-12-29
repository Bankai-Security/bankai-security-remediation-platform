# Repository boundaries

| Repository | Language | Owns |
|---|---|---|
| `bankai-security-remediation-platform` | TypeScript | Product, API, workers, Schrift, Quincy, integrations, database, desktop app, lockfile runner |
| `kido-coding-agent` | Python | Kido: command line, HTTP service, sandbox, benchmarks |

- The repositories share no code. They share one [HTTP contract](KIDO_INTEGRATION.md), defined in Bankai and copied to Kido's tests.
- Kido runs on its own, from the command line or as a service, without Bankai.
- Bankai runs without Kido, using its simpler built-in fixer.
- Kido knows nothing about Bankai's tickets, projects, database or Jira.
- Both repositories are public. Customer data, secrets, open weaknesses and the private test playground stay out of them.
- Soul King has no repository. See [SOUL_KING_FUTURE_INTEGRATION.md](SOUL_KING_FUTURE_INTEGRATION.md).
