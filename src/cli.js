#!/usr/bin/env node
import { loadConfig, parseDurationMs } from "./config.js";
import { clearPause, readPauseUntil, readStatusFile, runDaemon, setPauseUntil } from "./daemon.js";
import { buildActivity } from "./format.js";
import { readSnapshot } from "./state.js";

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function printUsage() {
  console.log(`Usage: t3-code-presence <command> [options]

Commands:
  run                Run the foreground Rich Presence daemon
  status             Show daemon, pause, and last presence status
  pause [duration]   Pause presence (e.g. 30m, 2h; default 1h)
  resume             Resume presence immediately
  snapshot           Print live T3 Code snapshot and formatted Discord payload

Options:
  --config <path>    Path to config.json`);
}

function parseArgs(argv) {
  const positional = [];
  let configPath;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config" && i + 1 < argv.length) {
      configPath = argv[++i];
    } else if (arg === "-h" || arg === "--help") {
      return { help: true, positional, configPath };
    } else {
      positional.push(arg);
    }
  }
  return { help: false, positional, configPath };
}

async function main() {
  const { help, positional, configPath } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  if (help || !cmd) {
    printUsage();
    process.exit(help ? 0 : 1);
  }

  if (cmd === "run") {
    const config = loadConfig(configPath);
    await runDaemon({ config });
    return;
  }

  if (cmd === "pause") {
    const durationMs = parseDurationMs(positional[1]);
    const untilMs = Date.now() + durationMs;
    setPauseUntil(untilMs);
    console.log(`Paused until ${new Date(untilMs).toISOString()}`);
    return;
  }

  if (cmd === "resume") {
    clearPause();
    console.log("Resumed presence.");
    return;
  }

  if (cmd === "status") {
    const pauseUntilMs = readPauseUntil();
    const paused = typeof pauseUntilMs === "number" && pauseUntilMs > Date.now();
    const status = readStatusFile();
    const alive = status ? isPidAlive(status.pid) : false;

    console.log(`daemon: ${alive ? `running (pid ${status.pid})` : "stopped"}`);
    console.log(`paused: ${paused ? `yes (until ${new Date(pauseUntilMs).toISOString()})` : "no"}`);
    if (status) {
      console.log(`discord: ${status.connected ? "connected" : "disconnected"}`);
      console.log(`state: ${status.snapshot?.state ?? "unknown"}`);
      if (status.activity) {
        console.log(`presence: ${status.activity.details} | ${status.activity.state}`);
      } else {
        console.log("presence: (cleared)");
      }
      console.log(`updated: ${status.updatedAt}`);
    }
    return;
  }

  if (cmd === "snapshot") {
    const config = loadConfig(configPath);
    const snapshot = readSnapshot({ dbPath: config.dbPath });
    const activity = buildActivity(snapshot, config, Date.now());
    console.log(JSON.stringify({ snapshot, activity }, null, 2));
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
