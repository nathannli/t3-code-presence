import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./config.js";
import { buildActivity } from "./format.js";
import { createDiscordIpc } from "./ipc.js";
import { readSnapshot } from "./state.js";

const DEFAULT_STATE_DIR = path.join(REPO_ROOT, ".state");
const MIN_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;

export function getStatePaths(stateDir = DEFAULT_STATE_DIR) {
  return {
    stateDir,
    pausePath: path.join(stateDir, "pause.json"),
    statusPath: path.join(stateDir, "status.json"),
  };
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

export function readPauseUntil(stateDir = DEFAULT_STATE_DIR) {
  const { pausePath } = getStatePaths(stateDir);
  if (!fs.existsSync(pausePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pausePath, "utf8"));
    return typeof parsed?.pausedUntilMs === "number" ? parsed.pausedUntilMs : null;
  } catch {
    return null;
  }
}

export function setPauseUntil(pausedUntilMs, stateDir = DEFAULT_STATE_DIR) {
  const { pausePath } = getStatePaths(stateDir);
  writeJsonAtomic(pausePath, { pausedUntilMs });
}

export function clearPause(stateDir = DEFAULT_STATE_DIR) {
  const { pausePath } = getStatePaths(stateDir);
  try {
    fs.unlinkSync(pausePath);
  } catch {
    // ignore if absent
  }
}

export function readStatusFile(stateDir = DEFAULT_STATE_DIR) {
  const { statusPath } = getStatePaths(stateDir);
  if (!fs.existsSync(statusPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(statusPath, "utf8"));
  } catch {
    return null;
  }
}

export function createController(deps) {
  const {
    config,
    readSnapshot: getSnapshot,
    ipc,
    clock = () => Date.now(),
    getPauseUntil = () => null,
    onStatus = () => {},
    log = () => {},
  } = deps;

  let lastSentKey = undefined; // undefined = nothing sent on current connection
  let lastActivity = null;
  let backoffMs = MIN_BACKOFF_MS;
  let nextReconnectAtMs = 0;

  ipc.onClose?.(() => {
    lastSentKey = undefined;
    log("Discord IPC disconnected; will reconnect with backoff");
  });

  async function ensureConnected(nowMs) {
    if (ipc.isConnected()) return true;
    if (nowMs < nextReconnectAtMs) return false;
    try {
      await ipc.connect(config.clientId);
      backoffMs = MIN_BACKOFF_MS;
      nextReconnectAtMs = 0;
      lastSentKey = undefined;
      log("Connected to Discord IPC");
      return true;
    } catch (err) {
      nextReconnectAtMs = nowMs + backoffMs;
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
      log(`Discord IPC unavailable (${err instanceof Error ? err.message : String(err)}); retrying in ${Math.round((nextReconnectAtMs - nowMs) / 1000)}s`);
      return false;
    }
  }

  async function tick() {
    const nowMs = clock();
    const pausedUntilMs = getPauseUntil();
    const paused = typeof pausedUntilMs === "number" && pausedUntilMs > nowMs;

    const snapshot = getSnapshot();
    const desired = paused ? null : buildActivity(snapshot, config, nowMs);
    const desiredKey = desired ? JSON.stringify(desired) : null;

    let connected = ipc.isConnected();
    if (!connected && desired !== null) {
      connected = await ensureConnected(nowMs);
    }

    if (connected) {
      if (desiredKey !== lastSentKey) {
        try {
          if (desired === null) {
            if (lastSentKey !== undefined) {
              await ipc.clearActivity();
            }
          } else {
            await ipc.setActivity(desired);
          }
          lastSentKey = desiredKey;
          lastActivity = desired;
        } catch (err) {
          log(`Discord IPC send failed (${err instanceof Error ? err.message : String(err)})`);
          ipc.close?.();
          lastSentKey = undefined;
          connected = false;
        }
      }
    } else if (desired === null) {
      lastActivity = null;
    }

    const status = {
      pid: process.pid,
      updatedAt: new Date(nowMs).toISOString(),
      connected,
      paused,
      pausedUntil: paused ? new Date(pausedUntilMs).toISOString() : null,
      snapshot,
      activity: desired,
      lastSentActivity: lastActivity,
    };
    onStatus(status);
    return status;
  }

  return {
    tick,
    async shutdown() {
      try {
        if (ipc.isConnected() && lastSentKey !== null && lastSentKey !== undefined) {
          await ipc.clearActivity();
        }
      } catch {
        // best-effort clear on exit
      } finally {
        ipc.close?.();
      }
    },
  };
}

export async function runDaemon(options = {}) {
  const { config, stateDir = DEFAULT_STATE_DIR } = options;
  if (!config.clientId) {
    throw new Error("Missing clientId in config.json. Copy config.example.json to config.json and set your Discord Application ID.");
  }

  const ipc = createDiscordIpc();
  const { statusPath } = getStatePaths(stateDir);
  const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

  const controller = createController({
    config,
    readSnapshot: () => readSnapshot({ dbPath: config.dbPath, warn: log }),
    ipc,
    getPauseUntil: () => readPauseUntil(stateDir),
    onStatus: (status) => {
      try {
        writeJsonAtomic(statusPath, status);
      } catch {
        // ignore status write errors
      }
    },
    log,
  });

  log(`Starting t3-code-presence daemon (poll=${config.pollIntervalSeconds}s, db=${config.dbPath})`);

  let stopping = false;
  let timer = null;

  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    if (timer) clearInterval(timer);
    log(`Received ${signal}; clearing presence and exiting`);
    await controller.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  await controller.tick();
  timer = setInterval(() => {
    if (!stopping) {
      void controller.tick();
    }
  }, config.pollIntervalSeconds * 1000);
}
