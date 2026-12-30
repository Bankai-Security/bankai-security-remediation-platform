import { Router } from "express";
import { getLiveTests, liveTestSchema, startLiveTest } from "../controllers/live-test.controller.js";
import { validateBody } from "../middleware/validate-body.js";

export const liveTestRouter = Router({ mergeParams: true });

liveTestRouter.get("/", getLiveTests);
liveTestRouter.post("/", validateBody(liveTestSchema), startLiveTest);
