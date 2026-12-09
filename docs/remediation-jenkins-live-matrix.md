# Live Jenkins matrix execution

Docker Desktop Engine 29.6.1 ran a fresh Jenkins 2.580.3 controller on loopback using the Jenkins LTS JDK 21 image, digest sha256:161ec15b027ea80911256552191034bf2aaede1aa39dd06ca1fef60d9b585be5. Bankai's controllerPreflight ran with an authenticated bootstrap account. It reported all four missing plugins (GitHub Branch Source, Workflow Multibranch, Pipeline Model Definition and CloudBees Folder) and the missing trusted-docker executor in one response. This is a failed fresh-controller onboarding prerequisite test. No PR build was triggered.

| Scenario | Individual | Enterprise |
|---|---|---|
| Happy path | Not executed¹ | Not executed² |
| CI failure | Not executed¹ | Not executed² |
| Image digest mismatch | Not executed¹ | Not executed² |
| Successful rollout serving old SHA | Not executed¹ | Not executed² |
| New head during run | Not executed¹ | Not executed² |
| Duplicate trigger | Not executed¹ | Not executed² |
| Desktop offline at completion | Not executed¹ | Not executed² |
| Two concurrent PRs | Not executed¹ | Not executed² |
| App without /ready | Not executed¹ | Not executed² |

1. Fresh controller failed the connect preflight before queueing. Human setup is still required for plugins and the trusted executor.
2. An enrolled disposable Bankai project and repository for PR creation, force-push, webhook delivery and publication were not established. No enterprise folder/agent/proxy/registry end-to-end fixture ran.
