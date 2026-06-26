import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { db } from "../db";
import { runPipeline, deleteDeployment } from "../pipeline";
import { randomUUID } from "crypto";

export const deploymentsRouter = new Hono();

deploymentsRouter.get("/", (c) => {
  const deployments = db
    .prepare("SELECT * FROM deployments ORDER BY created_at DESC")
    .all();
  return c.json(deployments);
});

deploymentsRouter.get("/:id", (c) => {
  const deployment = db
    .prepare("SELECT * FROM deployments WHERE id = ?")
    .get(c.req.param("id"));
  if (!deployment) return c.json({ error: "Not found" }, 404);
  return c.json(deployment);
});

deploymentsRouter.get("/:id/logs", (c) => {
  const deployment = db
    .prepare("SELECT id FROM deployments WHERE id = ?")
    .get(c.req.param("id"));
  if (!deployment) return c.json({ error: "Not found" }, 404);

  const logs = db
    .prepare(
      "SELECT message, timestamp FROM logs WHERE deployment_id = ? ORDER BY id ASC"
    )
    .all(c.req.param("id"));
  return c.json(logs);
});

deploymentsRouter.get("/:id/logs/stream", (c) => {
  const id = c.req.param("id");
  const deployment = db
    .prepare("SELECT id FROM deployments WHERE id = ?")
    .get(id);
  if (!deployment) return c.json({ error: "Not found" }, 404);

  return streamSSE(c, async (stream) => {
    let lastLogId = 0;
    let doneSent = false;

    while (true) {
      // Grab any log lines written since we last checked
      const newLogs = db
        .prepare(
          "SELECT id, message FROM logs WHERE deployment_id = ? AND id > ? ORDER BY id ASC"
        )
        .all(id, lastLogId) as { id: number; message: string }[];

      for (const log of newLogs) {
        await stream.writeSSE({ data: log.message });
        lastLogId = log.id;
      }

      const dep = db
        .prepare("SELECT status FROM deployments WHERE id = ?")
        .get(id) as { status: string };

      // On "failed" we're truly done — send the done event and close.
      if (dep.status === "failed") {
        await stream.writeSSE({ event: "done", data: dep.status });
        break;
      }

      // On "running" the build pipeline is finished, but the container is alive
      // and producing logs. Send "done" once (so the UI can drop the "live build"
      // indicator), then keep tailing — container stdout flows through the same
      // log table. The loop ends when the client disconnects (writeSSE throws).
      if (dep.status === "running" && !doneSent) {
        await stream.writeSSE({ event: "done", data: dep.status });
        doneSent = true;
      }

      await stream.sleep(500);
    }
  });
});

deploymentsRouter.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const deployment = db
    .prepare("SELECT id FROM deployments WHERE id = ?")
    .get(id);
  if (!deployment) return c.json({ error: "Not found" }, 404);

  await deleteDeployment(id);
  return c.json({ ok: true });
});

deploymentsRouter.post("/", async (c) => {
  const body = await c.req.json<{ gitUrl: string; env?: string }>();

  if (!body.gitUrl) {
    return c.json({ error: "gitUrl is required" }, 400);
  }

  const id = randomUUID();

  // env is the raw textarea string ("KEY=VALUE\n..."). We store it as-is and
  // parse at container-start time, so the user can re-read what they typed.
  db.prepare(
    "INSERT INTO deployments (id, git_url, status, env_vars) VALUES (?, ?, 'pending', ?)"
  ).run(id, body.gitUrl, body.env ?? null);

  const deployment = db
    .prepare("SELECT * FROM deployments WHERE id = ?")
    .get(id);

  // Fire-and-forget — pipeline runs in the background, HTTP returns immediately
  runPipeline(id, body.gitUrl).catch((err) =>
    console.error(`[pipeline] unhandled error for ${id}:`, err)
  );

  return c.json(deployment, 201);
});
