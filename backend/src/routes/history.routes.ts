import { Router } from "express";
import { getHistory } from "../controllers/history.controller.js";

export const historyRouter = Router({ mergeParams: true });

historyRouter.get("/", getHistory);
