import { Worker } from "bullmq";
import { deliverNextPipelineEvidence, sweepPipelineDeadlines } from "./modules/quincy/index.js";
import { processFixPrJob } from "./jobs/fix-pr.job.js";
import { processRepoScanJob } from "./jobs/repo-scan.job.js";
import { processJenkinsRetryJob } from "./jobs/jenkins-retry.job.js";
import { lookForLiveTests, sweepLiveTests } from "./jobs/live-test.job.js";
import { env } from "./env.js";
import { logger } from "./lib/logger.js";
import { waitingAgeMs } from "./lib/queue-telemetry.js";
import { fixPrQueue, FIX_PR_QUEUE_NAME, jenkinsRetryQueue, JENKINS_RETRY_QUEUE_NAME, redisConnection, repoScanQueue, REPO_SCAN_QUEUE_NAME } from "./lib/queue.js";

function redisTarget(url: string): { host: string; pathname: string } {
  try { const parsed = new URL(url); return { host: parsed.host, pathname: parsed.pathname || "/" }; }
  catch { return { host: "(unparseable REDIS_URL)", pathname: "/" }; }
}

logger.info({ redis: redisTarget(env.REDIS_URL), queues: [REPO_SCAN_QUEUE_NAME, FIX_PR_QUEUE_NAME, JENKINS_RETRY_QUEUE_NAME] }, "Bankai worker process starting");

const scanWorker = new Worker(REPO_SCAN_QUEUE_NAME, processRepoScanJob, { connection: redisConnection, concurrency: 1 });
const fixWorker = new Worker(FIX_PR_QUEUE_NAME, processFixPrJob, { connection: redisConnection, concurrency: 2 });
const jenkinsRetryWorker = new Worker(JENKINS_RETRY_QUEUE_NAME, processJenkinsRetryJob, { connection: redisConnection, concurrency: 1 });

for (const [queueName, worker] of [[REPO_SCAN_QUEUE_NAME, scanWorker], [FIX_PR_QUEUE_NAME, fixWorker], [JENKINS_RETRY_QUEUE_NAME, jenkinsRetryWorker]] as const) {
  worker.on("active", job => logger.info({ event: "queue.job.active", queue: queueName, request_id: job.data.requestId, jobId: job.id, attempt: job.attemptsMade }, "Bankai job active"));
  worker.on("completed", job => logger.info({ event: "queue.job.completed", queue: queueName, request_id: job.data.requestId, jobId: job.id, durationMs: job.finishedOn && job.processedOn ? job.finishedOn - job.processedOn : undefined }, "Bankai job completed"));
  worker.on("stalled", jobId => logger.warn({ event: "queue.job.stalled", queue: queueName, jobId }, "Bankai job stalled"));
  worker.on("failed", (job, err) => logger.error({ event: "queue.job.failed", queue: queueName, request_id: job?.data.requestId, jobId: job?.id, attempt: job?.attemptsMade, err }, "Bankai job failed"));
}

const queues = [repoScanQueue, fixPrQueue, jenkinsRetryQueue];
const sampleQueueDepth = async () => {
  for (const queue of queues) {
    try {
      const counts = await queue.getJobCounts("waiting", "active", "delayed", "failed");
      const oldestWaiting = (counts.waiting ?? 0) > 0 ? (await queue.getWaiting(0, 0))[0] : undefined;
      logger.info({ event: "queue.depth", queue: queue.name, ...counts, oldestWaitingAgeMs: oldestWaiting ? waitingAgeMs(oldestWaiting.timestamp) : null }, "Queue depth sample");
    } catch (err) { logger.warn({ event: "queue.depth.error", queue: queue.name, err }, "Could not sample queue depth"); }
  }
};
void sampleQueueDepth();
setInterval(() => { void sampleQueueDepth(); }, 60_000).unref();

let deliveringEvidence = false;
const drainEvidence = async () => {
  if (deliveringEvidence) return;
  deliveringEvidence = true;
  try { for (let count=0;count<20;count++) if (!await deliverNextPipelineEvidence()) break; }
  catch (error) { logger.warn({err:error}, "Evidence delivery worker will retry"); }
  finally { deliveringEvidence = false; }
};
void drainEvidence();
setInterval(() => { void drainEvidence(); void lookForLiveTests(); }, 15_000).unref();

// Deadlines used to apply only when someone opened Tickets. Check them here so an offline Desktop shows as timed out.
let sweepingDeadlines = false;
const sweepDeadlines = async () => {
  if (sweepingDeadlines) return;
  sweepingDeadlines = true;
  try { await sweepPipelineDeadlines(); }
  catch (error) { logger.warn({err:error}, "Pipeline deadline sweep will retry"); }
  finally { sweepingDeadlines = false; }
};
setInterval(() => { void sweepDeadlines(); void sweepLiveTests(); }, 60_000).unref();
