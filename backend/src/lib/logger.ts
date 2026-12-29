import pino, { type LoggerOptions } from "pino";

// Not from env.ts: a scan in a sandbox logs too, and has none of the backend's settings.
const NODE_ENV = process.env.NODE_ENV || "development";

const options: LoggerOptions = {
  level: NODE_ENV === "production" ? "info" : "debug",
  base: {
    service: process.env.DD_SERVICE ?? "bankai-backend",
    env: process.env.DD_ENV ?? NODE_ENV,
    version: process.env.DD_VERSION ?? "unknown",
    "git.sha": process.env.GIT_SHA ?? "unknown",
    "deployment.id": process.env.DEPLOYMENT_ID ?? "unknown",
    "jenkins.build": process.env.JENKINS_BUILD ?? "unknown",
  },
  redact: {
    paths: [
      "req.headers",
      "res.headers",
      "req.headers.cookie",
      "req.headers.authorization",
      "*.password",
      "*.accessToken",
      "*.refreshToken",
      "*.access_token",
      "*.refresh_token",
      "*.apiToken",
      "*.jira_api_token_enc",
    ],
    censor: "[redacted]",
  },
};

if (NODE_ENV !== "production") {
  options.transport = { target: "pino-pretty", options: { colorize: true } };
}

export const logger = pino(options);
