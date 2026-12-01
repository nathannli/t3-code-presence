import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.js";
import { createController } from "../src/daemon.js";
import { readSnapshot } from "../src/state.js";

function createFixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-presence-test-"));
  const dbPath = path.join(dir, "statev2.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_provider_sessions (
      provider_session_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  return {
    db,
    dbPath,
    cleanup() {
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createFakeIpc(options = {}) {
  let connected = false;
  let closeCb = null;
  const calls = [];
  let failConnect = Boolean(options.failConnect);

  return {
    calls,
    setFailConnect(v) {
      failConnect = v;
    },
    simulateDisconnect() {
      connected = false;
      closeCb?.();
    },
    async connect(clientId) {
      calls.push({ op: "connect", clientId });
      if (failConnect) throw new Error("ENOENT: discord not running");
      connected = true;
    },
    async setActivity(activity) {
      if (!connected) throw new Error("not connected");
      calls.push({ op: "setActivity", activity });
    },
    async clearActivity() {
      if (!connected) throw new Error("not connected");
      calls.push({ op: "clearActivity" });
    },
    isConnected() {
      return connected;
    },
    onClose(cb) {
      closeCb = cb;
    },
    close() {
      connected = false;
    },
  };
}

function makeConfig(overrides = {}) {
  return {
    ...DEFAULT_CONFIG,
    clientId: "1234567890",
    projects: {},
    images: { ...DEFAULT_CONFIG.images, providers: { ...DEFAULT_CONFIG.images.providers } },
    ...overrides,
  };
}

describe("daemon controller & SQLite WAL reader", () => {
  it("V1: clears presence when t3code is not running even with stale running rows", async () => {
    const fixture = createFixtureDb();
    try {
      fixture.db
        .prepare("INSERT INTO projection_projects VALUES (?, ?, ?)")
        .run("p1", "demo-app", "/home/user/demo-app");
      fixture.db
        .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)")
        .run("t1", "p1", "Secret task", "antigravity", "2026-12-01T20:00:00.000Z", JSON.stringify({}));
      fixture.db
        .prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, 'running', ?, NULL, ?)")
        .run(
          "r1",
          "t1",
          "antigravity",
          "2026-12-01T20:00:00.000Z",
          JSON.stringify({ startedAt: "2026-12-01T20:00:00.000Z", modelSelection: { model: "gemini-4-neon" } }),
        );

      let running = true;
      const ipc = createFakeIpc();
      const ctrl = createController({
        config: makeConfig({ dbPath: fixture.dbPath }),
        readSnapshot: () => readSnapshot({ dbPath: fixture.dbPath, checkProcess: () => running }),
        ipc,
        clock: () => Date.parse("2026-12-01T20:01:00.000Z"),
      });

      await ctrl.tick();
      assert.equal(ipc.calls.filter((c) => c.op === "setActivity").length, 1);

      running = false;
      const status = await ctrl.tick();
      assert.equal(status.activity, null);
      assert.equal(ipc.calls.at(-1).op, "clearActivity");
    } finally {
      fixture.cleanup();
    }
  });

  it("V2, V4, V5: reads WAL DB read-only, prioritizes top-level active run, omits thread title and path", async () => {
    const fixture = createFixtureDb();
    try {
      fixture.db
        .prepare("INSERT INTO projection_projects VALUES (?, ?, ?)")
        .run("p1", "my-project", "/home/user/secret/path/my-project");
      fixture.db
        .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)")
        .run(
          "t-top",
          "p1",
          "Private top-level title",
          "codex",
          "2026-12-01T20:00:00.000Z",
          JSON.stringify({ branch: "feat/secret-branch" }),
        );
      fixture.db
        .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)")
        .run(
          "t-sub",
          "p1",
          "Subagent title",
          "codex",
          "2026-12-01T20:01:00.000Z",
          JSON.stringify({ lineage: { relationshipToParent: "subagent", parentThreadId: "t-top" } }),
        );
      fixture.db
        .prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, 'running', ?, NULL, ?)")
        .run(
          "r-top",
          "t-top",
          "codex",
          "2026-12-01T20:00:00.000Z",
          JSON.stringify({ startedAt: "2026-12-01T20:00:05.000Z", modelSelection: { model: "openai/gpt-6.2-sol" } }),
        );
      fixture.db
        .prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, 'running', ?, NULL, ?)")
        .run(
          "r-sub",
          "t-sub",
          "codex",
          "2026-12-01T20:01:00.000Z",
          JSON.stringify({ startedAt: "2026-12-01T20:01:00.000Z", modelSelection: { model: "openai/gpt-6.2-sol" } }),
        );

      const ipc = createFakeIpc();
      const ctrl = createController({
        config: makeConfig({ dbPath: fixture.dbPath }),
        readSnapshot: () => readSnapshot({ dbPath: fixture.dbPath, checkProcess: () => true }),
        ipc,
        clock: () => Date.parse("2026-12-01T20:02:00.000Z"),
      });

      const status = await ctrl.tick();
      assert.equal(status.snapshot.primaryThread.threadId, "t-top");
      assert.equal(status.snapshot.activeRuns, 2);

      const serialized = JSON.stringify(status.activity);
      assert.ok(serialized.includes("Working on my-project"));
      assert.ok(serialized.includes("2 agents running"));
      assert.ok(!serialized.includes("Private top-level title"));
      assert.ok(!serialized.includes("/home/user"));
      assert.ok(!serialized.includes("feat/secret-branch"));
    } finally {
      fixture.cleanup();
    }
  });

  it("V3: hides project mapped to 'hidden' in config.projects", async () => {
    const fixture = createFixtureDb();
    try {
      fixture.db
        .prepare("INSERT INTO projection_projects VALUES (?, ?, ?)")
        .run("p1", "client-secret", "/home/user/work/client-secret");
      fixture.db
        .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)")
        .run("t1", "p1", "Title", "claudeAgent", "2026-12-01T20:00:00.000Z", JSON.stringify({}));
      fixture.db
        .prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, 'running', ?, NULL, ?)")
        .run("r1", "t1", "claudeAgent", "2026-12-01T20:00:00.000Z", JSON.stringify({}));

      const ipc = createFakeIpc();
      const ctrl = createController({
        config: makeConfig({ dbPath: fixture.dbPath, projects: { "client-secret": "hidden" } }),
        readSnapshot: () => readSnapshot({ dbPath: fixture.dbPath, checkProcess: () => true }),
        ipc,
        clock: () => Date.parse("2026-12-01T20:01:00.000Z"),
      });

      const status = await ctrl.tick();
      assert.equal(status.activity, null);
      assert.equal(ipc.calls.filter((c) => c.op === "setActivity").length, 0);
    } finally {
      fixture.cleanup();
    }
  });

  it("V6, V7, V8: enforces idle timeout, pause/resume, and deduplicates identical updates", async () => {
    const fixture = createFixtureDb();
    try {
      fixture.db
        .prepare("INSERT INTO projection_projects VALUES (?, ?, ?)")
        .run("p1", "t3-code-presence", "/home/user/t3-code-presence");
      fixture.db
        .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)")
        .run(
          "t1",
          "p1",
          "Title",
          "antigravity",
          "2026-12-01T20:00:00.000Z",
          JSON.stringify({ lastVisitedAt: "2026-12-01T20:00:00.000Z", modelSelection: { model: "gemini-4-neon" } }),
        );

      let nowMs = Date.parse("2026-12-01T20:05:00.000Z");
      let pauseUntilMs = null;
      const ipc = createFakeIpc();
      const ctrl = createController({
        config: makeConfig({ dbPath: fixture.dbPath, hideAfterIdleMinutes: 15 }),
        readSnapshot: () => readSnapshot({ dbPath: fixture.dbPath, checkProcess: () => true }),
        ipc,
        clock: () => nowMs,
        getPauseUntil: () => pauseUntilMs,
      });

      // First tick sends idle activity
      await ctrl.tick();
      assert.equal(ipc.calls.filter((c) => c.op === "setActivity").length, 1);

      // Second tick with identical state does NOT resend (V8)
      await ctrl.tick();
      assert.equal(ipc.calls.filter((c) => c.op === "setActivity").length, 1);

      // Pause clears presence (V7)
      pauseUntilMs = nowMs + 60_000;
      await ctrl.tick();
      assert.equal(ipc.calls.at(-1).op, "clearActivity");

      // After pause expires, presence resumes (V7)
      nowMs += 120_000;
      await ctrl.tick();
      assert.equal(ipc.calls.at(-1).op, "setActivity");

      // After idle timeout (16m > 15m), presence clears (V6)
      nowMs = Date.parse("2026-12-01T20:16:00.000Z");
      await ctrl.tick();
      assert.equal(ipc.calls.at(-1).op, "clearActivity");
    } finally {
      fixture.cleanup();
    }
  });

  it("V9: backs off when Discord is unavailable and pushes presence once reconnected", async () => {
    const ipc = createFakeIpc({ failConnect: true });
    let nowMs = 1_000_000;
    const snap = {
      t3Running: true,
      state: "working",
      activeRuns: 1,
      primaryThread: {
        projectTitle: "demo",
        workspaceRoot: "/tmp/demo",
        threadTitle: "t",
        branch: null,
        provider: "codex",
        model: "gpt-6.2-sol",
        startedAtMs: 990_000,
        lastActivityAtMs: 990_000,
      },
    };

    const ctrl = createController({
      config: makeConfig(),
      readSnapshot: () => snap,
      ipc,
      clock: () => nowMs,
    });

    await ctrl.tick();
    assert.equal(ipc.calls.length, 1); // failed connect

    // Within backoff window (1s later): does not spam connect
    nowMs += 1_000;
    await ctrl.tick();
    assert.equal(ipc.calls.length, 1);

    // After backoff expires & Discord comes up: connects and pushes activity
    ipc.setFailConnect(false);
    nowMs += 10_000;
    await ctrl.tick();
    assert.equal(ipc.isConnected(), true);
    assert.equal(ipc.calls.at(-1).op, "setActivity");
  });

  it("V10: degrades gracefully on missing tables or invalid JSON without throwing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-presence-bad-"));
    const dbPath = path.join(dir, "empty.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE unrelated (id TEXT);");
    db.close();

    const warnings = [];
    try {
      const snap = readSnapshot({
        dbPath,
        checkProcess: () => true,
        warn: (msg) => warnings.push(msg),
      });
      assert.equal(snap.t3Running, true);
      assert.equal(snap.state, "idle");
      assert.equal(snap.primaryThread, null);
      assert.ok(warnings.length >= 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
