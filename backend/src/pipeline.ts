import { exec, spawn } from "child_process";
import { promisify } from "util";
import { existsSync } from "fs";
import { Writable } from "stream";
import path from "path";
import Docker from "dockerode";
import { db } from "./db";

const execAsync = promisify(exec);

const docker = new Docker({ socketPath: "/var/run/docker.sock" });
const DOCKER_NETWORK = "deploykit_app";
const PORT_MIN = 4000;
const PORT_MAX = 4099;

function setStatus(id: string, status: string) {
  db.prepare("UPDATE deployments SET status = ? WHERE id = ?").run(status, id);
}

function addLog(deploymentId: string, message: string) {
  db.prepare(
    "INSERT INTO logs (deployment_id, message) VALUES (?, ?)"
  ).run(deploymentId, message);
}

// A Writable that buffers incoming bytes, splits on newlines, and writes
// each complete line to the deployment's log table. Carries over partial
// lines across chunks so we never split a line mid-word.
function makeLineWriter(id: string, prefix = ""): Writable {
  let buf = "";
  return new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const out = (prefix + line).trimEnd();
        if (out) addLog(id, out);
      }
      cb();
    },
    final(cb) {
      // flush any trailing partial line when the stream ends
      if (buf.trim()) addLog(id, (prefix + buf).trimEnd());
      buf = "";
      cb();
    },
  });
}

// Run a shell command and stream its output into the DB logs as it arrives.
// We use spawn (not exec) because builds take minutes and we want users to
// see progress live — exec only returns output after the command finishes.
async function run(id: string, cmd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", cmd]);

    child.stdout.pipe(makeLineWriter(id));
    child.stderr.pipe(makeLineWriter(id));

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command exited with code ${code}: ${cmd}`));
    });
  });
}

// On startup, any deployment caught mid-pipeline (cloning/building/starting)
// is now orphaned — the process that was running it is dead. Mark them failed
// so they don't sit as zombies forever in the UI.
function recoverOrphanedDeployments() {
  const orphaned = db
    .prepare(
      "SELECT id FROM deployments WHERE status IN ('pending', 'cloning', 'building', 'starting')"
    )
    .all() as { id: string }[];

  for (const { id } of orphaned) {
    addLog(id, "Backend restarted while this deployment was in progress — marking as failed.");
    setStatus(id, "failed");
  }

  if (orphaned.length > 0) {
    console.log(`[recovery] marked ${orphaned.length} orphaned deployment(s) as failed`);
  }
}

recoverOrphanedDeployments();

// Parse the user's env var textarea into Docker's "KEY=VALUE" array format.
// Rules: skip blank lines and "#" comments; split on the FIRST "=" so values
// containing "=" (like base64-encoded keys) survive intact.
function parseEnvVars(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue; // need a key before "="
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (key) out.push(`${key}=${value}`);
  }
  return out;
}

function claimPort(id: string): number {
  for (let port = PORT_MIN; port <= PORT_MAX; port++) {
    const taken = db.prepare("SELECT 1 FROM deployments WHERE port = ?").get(port);
    if (!taken) {
      db.prepare("UPDATE deployments SET port = ? WHERE id = ?").run(port, id);
      return port;
    }
  }
  throw new Error("No free ports in range 4000-4099");
}

// Tail the container's stdout + stderr into the deployment's log table.
// Docker multiplexes both streams over one connection (8-byte header per chunk
// tells which is which), so we use modem.demuxStream to split them back apart.
// Returns immediately — the streaming continues in the background until the
// container stops, at which point the stream ends naturally.
async function streamContainerLogs(id: string, container: Docker.Container) {
  const logStream = await container.logs({
    follow: true,
    stdout: true,
    stderr: true,
    tail: 0, // start from "now" — pipeline logs already covered earlier output
  });

  const stdoutWriter = makeLineWriter(id);
  const stderrWriter = makeLineWriter(id);
  docker.modem.demuxStream(logStream, stdoutWriter, stderrWriter);

  logStream.on("end", () => {
    stdoutWriter.end();
    stderrWriter.end();
  });
  logStream.on("error", () => {
    stdoutWriter.end();
    stderrWriter.end();
  });
}

async function addCaddyRoute(deploymentId: string, port: number) {
  const config = {
    listen: [`:${port}`],
    routes: [
      {
        handle: [
          {
            handler: "reverse_proxy",
            upstreams: [{ dial: `deploy-${deploymentId}:3000` }],
          },
        ],
      },
    ],
  };

  const res = await fetch(
    `http://caddy:2019/config/apps/http/servers/deploy-${deploymentId}`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "Origin": "http://backend",
      },
      body: JSON.stringify(config),
    }
  );

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Caddy rejected config (${res.status}): ${body}`);
  }
}

// Tear down everything related to a deployment.
// Each step is independent and tolerant of "already gone" — partial state is normal
// for a failed deploy (e.g. no container if the build never finished).
export async function deleteDeployment(id: string) {
  // 1. Stop + remove the container
  try {
    const container = docker.getContainer(`deploy-${id}`);
    await container.stop().catch(() => {});
    await container.remove().catch(() => {});
  } catch {}

  // 2. Remove the built image
  try {
    await docker.getImage(`deploy-${id}:latest`).remove().catch(() => {});
  } catch {}

  // 3. Delete the Caddy route (frees the port)
  try {
    await fetch(
      `http://caddy:2019/config/apps/http/servers/deploy-${id}`,
      { method: "DELETE", headers: { Origin: "http://backend" } }
    ).catch(() => {});
  } catch {}

  // 4. Delete the DB rows (logs first because of the FK relationship)
  db.prepare("DELETE FROM logs WHERE deployment_id = ?").run(id);
  db.prepare("DELETE FROM deployments WHERE id = ?").run(id);
}

export async function runPipeline(id: string, gitUrl: string) {
  const cloneDir = `/tmp/deploy-${id}`;

  try {
    // ── Step 1: Clone ──────────────────────────────────────────────────────
    setStatus(id, "cloning");
    addLog(id, `Cloning ${gitUrl}…`);
    await run(id, `GIT_TERMINAL_PROMPT=0 git clone ${gitUrl} ${cloneDir}`);
    addLog(id, "Clone complete.");

    // ── Step 2: Build Docker image ─────────────────────────────────────────
    setStatus(id, "building");
    const imageTag = `deploy-${id}:latest`;

    const hasDockerfile = existsSync(path.join(cloneDir, "Dockerfile"));

    if (hasDockerfile) {
      addLog(id, "Dockerfile found — building with docker build…");
      await run(id, `docker build -t ${imageTag} ${cloneDir}`);
    } else {
      addLog(id, "No Dockerfile — trying Railpack auto-detection…");
      await run(id, `railpack build ${cloneDir} --name ${imageTag}`);
    }

    addLog(id, "Build complete.");

    // ── Step 3: Start the container ────────────────────────────────────────
    setStatus(id, "starting");
    const port = claimPort(id);
    addLog(id, `Starting container on port ${port}…`);

    // Pull the user-supplied env vars saved at deploy time.
    // PORT=3000 stays last so we always tell the app which port to bind to,
    // even if the user didn't set one.
    const row = db
      .prepare("SELECT env_vars FROM deployments WHERE id = ?")
      .get(id) as { env_vars: string | null };
    const userEnv = parseEnvVars(row.env_vars);
    if (userEnv.length > 0) {
      addLog(id, `Injecting ${userEnv.length} env var${userEnv.length === 1 ? "" : "s"}.`);
    }

    const container = await docker.createContainer({
      Image: imageTag,
      name: `deploy-${id}`,
      Env: [...userEnv, "PORT=3000"],
      HostConfig: {
        NetworkMode: DOCKER_NETWORK,
      },
    });
    await container.start();
    addLog(id, "Container started.");

    // Tail the container's own stdout/stderr into our log table so users can
    // see the running app's output (including crash errors) right in the UI.
    // Fire-and-forget — this stream stays open until the container stops.
    streamContainerLogs(id, container).catch((err) => {
      console.error(`[logs] container stream failed for ${id}:`, err);
    });

    // ── Step 4: Tell Caddy about this container ────────────────────────────
    addLog(id, "Registering reverse proxy route with Caddy…");
    await addCaddyRoute(id, port);

    const url = `http://localhost:${port}`;
    db.prepare(
      "UPDATE deployments SET status = ?, image_tag = ?, url = ? WHERE id = ?"
    ).run("running", imageTag, url, id);

    addLog(id, `Deployment live at ${url}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    addLog(id, `Pipeline failed: ${msg}`);
    setStatus(id, "failed");
  } finally {
    await execAsync(`rm -rf ${cloneDir}`).catch(() => {});
  }
}
