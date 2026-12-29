// Runs inside a sandbox: scans one unpacked commit and writes the result. It gets no secrets and no settings.
// Usage: node scan-job.js OWNER/REPO COMMIT ARCHIVE RESULT
import { writeFile } from "node:fs/promises";
import { scanArchive } from "./scan.js";

const [repo, commitSha, archive, result] = process.argv.slice(2);
if (!repo || !commitSha || !archive || !result) throw new Error("Usage: scan-job.js OWNER/REPO COMMIT ARCHIVE RESULT");
await writeFile(result, JSON.stringify(await scanArchive(archive, repo, commitSha)));
