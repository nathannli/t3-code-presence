import { randomUUID } from "node:crypto";
import { connect as netConnect } from "node:net";

export const OP_HANDSHAKE = 0;
export const OP_FRAME = 1;
export const OP_CLOSE = 2;
export const OP_PING = 3;
export const OP_PONG = 4;

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export function encodeFrame(op, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  const header = Buffer.alloc(8);
  header.writeInt32LE(op, 0);
  header.writeInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

export function getDefaultIpcPaths() {
  if (process.platform === "win32") {
    return Array.from({ length: 10 }, (_, i) => `\\\\?\\pipe\\discord-ipc-${i}`);
  }
  const bases = [];
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (runtimeDir) {
    const clean = runtimeDir.replace(/\/$/, "");
    bases.push(clean, `${clean}/app/com.discordapp.Discord`, `${clean}/snap.discord`);
  }
  for (const dir of [process.env.TMPDIR, process.env.TMP, process.env.TEMP, "/tmp"]) {
    if (dir) {
      const clean = dir.replace(/\/$/, "");
      if (!bases.includes(clean)) bases.push(clean);
    }
  }
  const paths = [];
  for (const base of bases) {
    for (let i = 0; i < 10; i++) {
      paths.push(`${base}/discord-ipc-${i}`);
    }
  }
  return paths;
}

function openSocket(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = netConnect(socketPath);
    const onError = (err) => {
      socket.destroy();
      reject(err);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.off("error", onError);
      resolve(socket);
    });
  });
}

async function openFirstSocket(paths) {
  let lastErr = new Error("ENOENT: no Discord IPC socket found");
  for (const p of paths) {
    try {
      return await openSocket(p);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export function createDiscordIpc(options = {}) {
  const getPaths = options.socketPaths
    ? () => options.socketPaths
    : getDefaultIpcPaths;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  let socket = null;
  let ready = false;
  let closeListeners = [];
  const pending = new Map();

  function teardown() {
    const wasReady = ready;
    ready = false;
    if (socket) {
      socket.removeAllListeners();
      socket.destroy();
      socket = null;
    }
    for (const settle of pending.values()) {
      settle(new Error("Discord IPC socket closed"));
    }
    pending.clear();
    if (wasReady) {
      for (const listener of closeListeners) {
        try {
          listener();
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  function attachReader(sock, onFrame) {
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8) {
        const op = buf.readInt32LE(0);
        const len = buf.readInt32LE(4);
        if (len < 0 || len > 10 * 1024 * 1024) {
          teardown();
          return;
        }
        if (buf.length < 8 + len) break;
        const body = buf.subarray(8, 8 + len).toString("utf8");
        buf = buf.subarray(8 + len);
        let payload = {};
        try {
          payload = JSON.parse(body);
        } catch {
          // ignore malformed frame
        }
        if (op === OP_PING) {
          try {
            sock.write(encodeFrame(OP_PONG, payload));
          } catch {
            // ignore write errors
          }
          continue;
        }
        if (op === OP_CLOSE) {
          teardown();
          return;
        }
        onFrame(op, payload);
      }
    });
    sock.on("error", () => teardown());
    sock.on("close", () => teardown());
  }

  async function sendCommand(cmd, args) {
    if (!socket || !ready) {
      throw new Error("Discord IPC is not connected");
    }
    const nonce = randomUUID();
    const reply = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(nonce);
        resolve(new Error(`${cmd} timed out`));
      }, requestTimeoutMs);
      pending.set(nonce, (frame) => {
        clearTimeout(timer);
        pending.delete(nonce);
        resolve(frame);
      });
      socket.write(encodeFrame(OP_FRAME, { cmd, args, nonce }));
    });
    if (reply instanceof Error) throw reply;
    if (reply.evt === "ERROR") {
      throw new Error(reply.data?.message || "Discord RPC error");
    }
    return reply;
  }

  return {
    async connect(clientId) {
      if (!clientId) {
        throw new Error("Missing Discord clientId in config.json");
      }
      teardown();
      const sock = await openFirstSocket(getPaths());
      socket = sock;
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) {
            teardown();
            reject(err);
          } else {
            resolve();
          }
        };
        const timer = setTimeout(() => finish(new Error("Discord IPC handshake timed out")), connectTimeoutMs);
        attachReader(sock, (op, frame) => {
          if (!ready && op === OP_FRAME && frame.cmd === "DISPATCH" && frame.evt === "READY") {
            ready = true;
            finish();
            return;
          }
          if (!ready && frame.evt === "ERROR") {
            finish(new Error(frame.data?.message || "Discord handshake rejected"));
            return;
          }
          if (frame.nonce && pending.has(frame.nonce)) {
            pending.get(frame.nonce)(frame);
          }
        });
        sock.once("close", () => finish(new Error("Discord closed socket during handshake")));
        sock.write(encodeFrame(OP_HANDSHAKE, { v: 1, client_id: String(clientId) }));
      });
    },

    async setActivity(activity) {
      await sendCommand("SET_ACTIVITY", { pid: process.pid, activity });
    },

    async clearActivity() {
      await sendCommand("SET_ACTIVITY", { pid: process.pid, activity: null });
    },

    isConnected() {
      return Boolean(socket && ready);
    },

    onClose(listener) {
      closeListeners.push(listener);
    },

    close() {
      teardown();
    },
  };
}
