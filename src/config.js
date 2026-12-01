import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

export const DEFAULT_CONFIG = Object.freeze({
  clientId: "",
  dbPath: "~/.t3/userdata/statev2.sqlite",
  pollIntervalSeconds: 5,
  hideAfterIdleMinutes: 15,
  showBranch: false,
  showThreadTitle: false,
  projects: {},
  images: {
    working: "t3_logo",
    idle: "t3_logo",
    providers: {
      claudeAgent: "claude",
      codex: "codex",
      antigravity: "gemini",
    },
  },
});

export function expandHome(filePath) {
  if (typeof filePath !== "string" || !filePath) return filePath;
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

export function resolveConfigPath(explicitPath) {
  if (explicitPath) return path.resolve(expandHome(explicitPath));
  if (process.env.T3_PRESENCE_CONFIG) {
    return path.resolve(expandHome(process.env.T3_PRESENCE_CONFIG));
  }
  return path.join(REPO_ROOT, "config.json");
}

export function loadConfig(explicitPath) {
  const configPath = resolveConfigPath(explicitPath);
  let userConfig = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf8");
    userConfig = JSON.parse(raw);
  }
  const merged = {
    ...DEFAULT_CONFIG,
    ...userConfig,
    projects: {
      ...DEFAULT_CONFIG.projects,
      ...(userConfig.projects && typeof userConfig.projects === "object" ? userConfig.projects : {}),
    },
    images: {
      ...DEFAULT_CONFIG.images,
      ...(userConfig.images && typeof userConfig.images === "object" ? userConfig.images : {}),
      providers: {
        ...DEFAULT_CONFIG.images.providers,
        ...(userConfig.images?.providers && typeof userConfig.images.providers === "object"
          ? userConfig.images.providers
          : {}),
      },
    },
  };
  merged.dbPath = expandHome(merged.dbPath);
  merged.pollIntervalSeconds = Math.max(1, Number(merged.pollIntervalSeconds) || 5);
  merged.hideAfterIdleMinutes = Math.max(0, Number(merged.hideAfterIdleMinutes) || 0);
  merged.clientId = String(merged.clientId ?? "").trim();
  return merged;
}

export function parseDurationMs(input, defaultMs = 60 * 60 * 1000) {
  if (input == null || input === "") return defaultMs;
  const match = String(input).trim().match(/^(\d+(?:\.\d+)?)\s*([smhd]?)$/i);
  if (!match) {
    throw new Error(`Invalid duration "${input}". Use formats like 30m, 2h, 90s, or 1d.`);
  }
  const value = Number(match[1]);
  const unit = (match[2] || "m").toLowerCase();
  const multipliers = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  const ms = Math.round(value * multipliers[unit]);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`Duration must be greater than zero: "${input}"`);
  }
  return ms;
}
