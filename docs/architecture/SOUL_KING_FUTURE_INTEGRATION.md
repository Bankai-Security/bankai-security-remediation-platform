# Soul King: future integration

Soul King, the planned learning service, does not exist. There is no repository, service, setting, table or placeholder for it, and nothing in Bankai or Kido waits for it. This page lists what it will need.

## Rules

- Bankai and Kido keep working when it is missing, slow or wrong.
- It advises. It never commits, verifies, merges or changes a ticket.
- It learns only from verified results. A merged pull request alone is not proof that a fix worked.
- One customer's code and findings never reach another customer.
- Its answers are untrusted input, like a repository's own text.

## What it will need

| Need | From | Missing today |
|---|---|---|
| Results of verified fixes | Quincy | A stored, final result per finding and commit. The vulnerability re-check is saved only for Jenkins runs |
| Advice for a new fix | Bankai asks before it calls Kido | A versioned contract in `backend/src/contracts/`, with a short time limit |
| What worked before | `remediation` | Kido's lessons exist per repository. Sharing them wider needs customers' consent |
| Vulnerability research | Public advisories | Everything |
| Dependency graph | `dependency-graph` | The module and its tables |

## Before starting

1. Verified results are stored (Quincy).
2. The founder decides what customers' data may be used for, and customers can refuse.
3. The contract is written and tested, as it is for Kido.
