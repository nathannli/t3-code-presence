import path from "node:path";

const PROVIDER_LABELS = {
  claudeAgent: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

function clampDiscordText(text, max = 128) {
  if (!text) return undefined;
  const clean = String(text).replace(/\s+/g, " ").trim();
  if (clean.length < 2) return undefined;
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

function lookupProjectRule(projectsMap, projectTitle, workspaceRoot) {
  if (!projectsMap || typeof projectsMap !== "object") return undefined;
  const candidates = [];
  if (projectTitle) candidates.push(projectTitle);
  if (workspaceRoot) {
    const base = path.basename(workspaceRoot.replace(/[\\/]+$/, ""));
    if (base) candidates.push(base);
  }
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(projectsMap, key)) {
      return projectsMap[key];
    }
  }
  const lowerEntries = Object.entries(projectsMap).map(([k, v]) => [k.toLowerCase(), v]);
  for (const key of candidates) {
    const lower = key.toLowerCase();
    const hit = lowerEntries.find(([k]) => k === lower);
    if (hit) return hit[1];
  }
  return undefined;
}

function formatModelLabel(provider, model) {
  const providerName = PROVIDER_LABELS[provider] || provider || "";
  if (model) {
    const shortModel = model.includes("/") ? model.split("/").pop() : model;
    if (providerName && !shortModel.toLowerCase().includes(providerName.toLowerCase())) {
      return `${providerName} · ${shortModel}`;
    }
    return shortModel;
  }
  return providerName;
}

export function buildActivity(snapshot, config, nowMs = Date.now()) {
  if (!snapshot || !snapshot.t3Running || snapshot.state === "offline") {
    return null;
  }

  const thread = snapshot.primaryThread;

  // Idle timeout check (V6)
  if (snapshot.state === "idle" && config.hideAfterIdleMinutes > 0) {
    const lastMs = thread?.lastActivityAtMs;
    if (typeof lastMs === "number" && nowMs - lastMs > config.hideAfterIdleMinutes * 60_000) {
      return null;
    }
  }

  // Project privacy / rename rule (V3)
  let projectLabel = "";
  if (thread) {
    const rule = lookupProjectRule(config.projects, thread.projectTitle, thread.workspaceRoot);
    if (typeof rule === "string" && rule.trim().toLowerCase() === "hidden") {
      return null;
    }
    if (typeof rule === "string" && rule.trim()) {
      projectLabel = rule.trim();
    } else if (
      thread.projectTitle &&
      thread.projectTitle.trim() &&
      thread.projectTitle.trim().toLowerCase() !== "no project"
    ) {
      projectLabel = thread.projectTitle.trim();
    }
  }

  const isWorking = snapshot.state === "working";
  let details = projectLabel
    ? isWorking
      ? `Working on ${projectLabel}`
      : `Idle in ${projectLabel}`
    : isWorking
      ? "Working in T3 Code"
      : "Idle in T3 Code";

  if (config.showBranch && thread?.branch) {
    details = `${details} (${thread.branch})`;
  }
  if (config.showThreadTitle && thread?.threadTitle) {
    details = `${details} · ${thread.threadTitle}`;
  }

  const modelLabel = thread ? formatModelLabel(thread.provider, thread.model) : "";
  let state;
  if (isWorking) {
    const count = Math.max(1, Number(snapshot.activeRuns) || 1);
    const runText = `${count} ${count === 1 ? "agent" : "agents"} running`;
    state = modelLabel ? `${modelLabel} · ${runText}` : runText;
  } else {
    state = modelLabel || "Waiting for input";
  }

  const activity = {
    details: clampDiscordText(details),
    state: clampDiscordText(state),
  };

  const startMs = thread?.startedAtMs;
  if (typeof startMs === "number" && Number.isFinite(startMs) && startMs > 0) {
    activity.timestamps = { start: Math.floor(startMs / 1000) };
  }

  const largeImage = isWorking ? config.images?.working : config.images?.idle;
  const smallImage = thread?.provider ? config.images?.providers?.[thread.provider] : undefined;
  if (largeImage || smallImage) {
    activity.assets = {};
    if (largeImage) {
      activity.assets.large_image = largeImage;
      activity.assets.large_text = "T3 Code";
    }
    if (smallImage) {
      activity.assets.small_image = smallImage;
      activity.assets.small_text = clampDiscordText(modelLabel || thread.provider) || "Agent";
    }
  }

  return activity;
}
