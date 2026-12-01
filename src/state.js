import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

const ACTIVE_RUN_STATUSES = ["running", "starting", "preparing", "queued"];

export function isT3CodeRunning() {
  if (process.platform === "linux") {
    try {
      const entries = fs.readdirSync("/proc");
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const comm = fs.readFileSync(`/proc/${entry}/comm`, "utf8").trim();
          if (comm === "t3code" || comm === "t3.AppImage") return true;
        } catch {
          // process exited between readdir and readFile
        }
      }
      return false;
    } catch {
      // fall through to pgrep
    }
  }

  if (process.platform === "win32") {
    try {
      const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq t3code.exe", "/NH"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      return /t3code\.exe/i.test(out);
    } catch {
      return false;
    }
  }

  try {
    execFileSync("pgrep", ["-x", "t3code"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function safeJsonParse(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseTimestampMs(value) {
  if (value == null) return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function extractModel(runPayload, threadPayload, sessionModel) {
  const fromRun = runPayload?.modelSelection?.model;
  if (typeof fromRun === "string" && fromRun.trim()) return fromRun.trim();
  const fromThread = threadPayload?.modelSelection?.model;
  if (typeof fromThread === "string" && fromThread.trim()) return fromThread.trim();
  if (typeof sessionModel === "string" && sessionModel.trim()) return sessionModel.trim();
  return null;
}

function getTableNames(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return new Set(rows.map((r) => r.name));
}

function querySessionModel(db, tables, threadId) {
  if (!threadId || !tables.has("orchestration_v2_projection_provider_sessions")) return null;
  try {
    const row = db
      .prepare(
        `SELECT model FROM orchestration_v2_projection_provider_sessions
         WHERE thread_id = ? AND model IS NOT NULL AND model != ''
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(threadId);
    return row?.model ?? null;
  } catch {
    return null;
  }
}

export function readSnapshot(options = {}) {
  const {
    dbPath,
    checkProcess = isT3CodeRunning,
    warn = (msg) => console.warn(msg),
  } = options;

  const t3Running = Boolean(checkProcess());
  if (!t3Running) {
    return {
      t3Running: false,
      state: "offline",
      activeRuns: 0,
      primaryThread: null,
    };
  }

  if (!dbPath || !fs.existsSync(dbPath)) {
    warn(`T3 Code DB not found at ${dbPath}`);
    return {
      t3Running: true,
      state: "idle",
      activeRuns: 0,
      primaryThread: null,
    };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = getTableNames(db);
    const hasRuns = tables.has("orchestration_v2_projection_runs");
    const hasThreads = tables.has("orchestration_v2_projection_threads");
    const hasProjects = tables.has("projection_projects");

    if (!hasRuns || !hasThreads) {
      warn("T3 Code DB schema missing expected orchestration_v2 tables; falling back to idle");
      return {
        t3Running: true,
        state: "idle",
        activeRuns: 0,
        primaryThread: null,
      };
    }

    const projectJoin = hasProjects
      ? "LEFT JOIN projection_projects p ON p.project_id = t.project_id"
      : "";
    const projectCols = hasProjects
      ? "p.title AS project_title, p.workspace_root AS workspace_root"
      : "'' AS project_title, '' AS workspace_root";

    const placeholders = ACTIVE_RUN_STATUSES.map(() => "?").join(", ");
    const activeRows = db
      .prepare(
        `SELECT
           r.run_id,
           r.thread_id,
           r.provider,
           r.status,
           r.requested_at,
           r.payload_json AS run_payload_json,
           t.project_id,
           t.title AS thread_title,
           t.default_provider,
           t.updated_at AS thread_updated_at,
           t.payload_json AS thread_payload_json,
           ${projectCols}
         FROM orchestration_v2_projection_runs r
         LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
         ${projectJoin}
         WHERE r.status IN (${placeholders})
         ORDER BY r.requested_at DESC`,
      )
      .all(...ACTIVE_RUN_STATUSES);

    if (activeRows.length > 0) {
      // Prefer top-level threads over subagents, then most recently requested.
      const sorted = [...activeRows].sort((a, b) => {
        const aPayload = safeJsonParse(a.thread_payload_json);
        const bPayload = safeJsonParse(b.thread_payload_json);
        const aSub = aPayload?.lineage?.relationshipToParent ? 1 : 0;
        const bSub = bPayload?.lineage?.relationshipToParent ? 1 : 0;
        if (aSub !== bSub) return aSub - bSub;
        const aTs = parseTimestampMs(a.requested_at) ?? 0;
        const bTs = parseTimestampMs(b.requested_at) ?? 0;
        return bTs - aTs;
      });

      const primary = sorted[0];
      const runPayload = safeJsonParse(primary.run_payload_json);
      const threadPayload = safeJsonParse(primary.thread_payload_json);
      const sessionModel = querySessionModel(db, tables, primary.thread_id);
      const startedAtMs =
        parseTimestampMs(runPayload?.workStartedAt) ??
        parseTimestampMs(runPayload?.startedAt) ??
        parseTimestampMs(primary.requested_at);

      return {
        t3Running: true,
        state: "working",
        activeRuns: activeRows.length,
        primaryThread: {
          threadId: primary.thread_id,
          projectTitle: primary.project_title || "",
          workspaceRoot: primary.workspace_root || "",
          threadTitle: primary.thread_title || "",
          branch: typeof threadPayload?.branch === "string" ? threadPayload.branch : null,
          provider: primary.provider || primary.default_provider || "",
          model: extractModel(runPayload, threadPayload, sessionModel),
          startedAtMs,
          lastActivityAtMs: startedAtMs,
        },
      };
    }

    // No active runs: pick most recently visited/updated top-level thread.
    const threadRows = db
      .prepare(
        `SELECT
           t.thread_id,
           t.project_id,
           t.title AS thread_title,
           t.default_provider,
           t.updated_at AS thread_updated_at,
           t.payload_json AS thread_payload_json,
           ${projectCols}
         FROM orchestration_v2_projection_threads t
         ${projectJoin}
         WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
         ORDER BY t.updated_at DESC
         LIMIT 50`,
      )
      .all();

    const topLevel = threadRows
      .map((row) => {
        const payload = safeJsonParse(row.thread_payload_json);
        const isSubagent = Boolean(payload?.lineage?.relationshipToParent);
        const lastVisitedMs = parseTimestampMs(payload?.lastVisitedAt);
        const updatedMs = parseTimestampMs(row.thread_updated_at);
        const activityMs = Math.max(lastVisitedMs ?? 0, updatedMs ?? 0) || null;
        return { row, payload, isSubagent, activityMs };
      })
      .filter((item) => !item.isSubagent)
      .sort((a, b) => (b.activityMs ?? 0) - (a.activityMs ?? 0));

    if (topLevel.length === 0) {
      return {
        t3Running: true,
        state: "idle",
        activeRuns: 0,
        primaryThread: null,
      };
    }

    const latest = topLevel[0];
    const sessionModel = querySessionModel(db, tables, latest.row.thread_id);

    return {
      t3Running: true,
      state: "idle",
      activeRuns: 0,
      primaryThread: {
        threadId: latest.row.thread_id,
        projectTitle: latest.row.project_title || "",
        workspaceRoot: latest.row.workspace_root || "",
        threadTitle: latest.row.thread_title || "",
        branch: typeof latest.payload?.branch === "string" ? latest.payload.branch : null,
        provider: latest.row.default_provider || "",
        model: extractModel(null, latest.payload, sessionModel),
        startedAtMs: latest.activityMs,
        lastActivityAtMs: latest.activityMs,
      },
    };
  } catch (err) {
    warn(`Failed reading T3 Code DB: ${err instanceof Error ? err.message : String(err)}`);
    return {
      t3Running: true,
      state: "idle",
      activeRuns: 0,
      primaryThread: null,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}
