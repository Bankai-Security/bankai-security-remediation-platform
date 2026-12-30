import { Router } from "express";
import { approveRepositoryProfile, getRepositoryProfile } from "../controllers/profile.controller.js";
import { validateBody } from "../middleware/validate-body.js";
import { approvalSchema } from "../modules/orchestration/repository-profile.js";

export const profileRouter = Router({ mergeParams: true });

profileRouter.get("/", getRepositoryProfile);
profileRouter.put("/approval", validateBody(approvalSchema), approveRepositoryProfile);
