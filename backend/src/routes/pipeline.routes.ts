import { Router } from "express";
import { cancelQueuedJenkinsRun, claimJenkinsRun, finishJenkinsRun, recordJenkinsAuditAction, reconcileJenkinsDeployment, reportJenkinsDeployment, reportJenkinsDeploymentVerification, reportJenkinsProgress, reportJenkinsSetupFailure, retryJenkinsDeployment, retryJenkinsDeploymentVerification, retryJenkinsVerification } from "../controllers/pipeline.controller.js";

export const pipelineRouter = Router({ mergeParams: true });
pipelineRouter.post("/claim", claimJenkinsRun);
pipelineRouter.post("/audit", recordJenkinsAuditAction);
pipelineRouter.post("/setup-failure", reportJenkinsSetupFailure);
pipelineRouter.post("/runs/:runId/result", finishJenkinsRun);
pipelineRouter.post("/runs/:runId/progress", reportJenkinsProgress);
pipelineRouter.post("/runs/:runId/deployment", reportJenkinsDeployment);
pipelineRouter.post("/runs/:runId/verification", reportJenkinsDeploymentVerification);
pipelineRouter.post("/tickets/:ticketId/cancel", cancelQueuedJenkinsRun);
pipelineRouter.post("/tickets/:ticketId/retry", retryJenkinsVerification);
pipelineRouter.post("/tickets/:ticketId/deployment-retry", retryJenkinsDeployment);
pipelineRouter.post("/tickets/:ticketId/deployment-verification-retry", retryJenkinsDeploymentVerification);
pipelineRouter.post("/tickets/:ticketId/deployment-reconcile", reconcileJenkinsDeployment);
