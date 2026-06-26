import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { logger } from "hono/logger";
import { cors } from "hono/cors";
import { deploymentsRouter } from "./routes/deployments";

const app = new Hono();

app.use("*", logger());
app.use("*", cors());

app.route("/deployments", deploymentsRouter);

app.get("/health", (c) => c.json({ ok: true }));

serve({ fetch: app.fetch, port: 3001 }, () => {
  console.log("Backend running on port 3001");
});
