import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createDiscordIpc, encodeFrame, OP_FRAME, OP_HANDSHAKE } from "../src/ipc.js";

function startMockDiscordServer(socketPath) {
  const received = [];
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8) {
        const op = buf.readInt32LE(0);
        const len = buf.readInt32LE(4);
        if (buf.length < 8 + len) break;
        const body = JSON.parse(buf.subarray(8, 8 + len).toString("utf8"));
        buf = buf.subarray(8 + len);
        received.push({ op, body });

        if (op === OP_HANDSHAKE) {
          socket.write(encodeFrame(OP_FRAME, { cmd: "DISPATCH", evt: "READY", data: { v: 1 } }));
        } else if (op === OP_FRAME && body.cmd === "SET_ACTIVITY") {
          socket.write(encodeFrame(OP_FRAME, { cmd: "SET_ACTIVITY", nonce: body.nonce, data: {} }));
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve({ server, received }));
  });
}

describe("Discord IPC loopback transport", () => {
  it("completes handshake, sends SET_ACTIVITY, clears activity, and handles disconnect", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-ipc-test-"));
    const socketPath = path.join(dir, "discord-ipc-0");
    const { server, received } = await startMockDiscordServer(socketPath);

    try {
      const ipc = createDiscordIpc({ socketPaths: [socketPath] });
      let closedCount = 0;
      ipc.onClose(() => {
        closedCount += 1;
      });

      await ipc.connect("999888777");
      assert.equal(ipc.isConnected(), true);
      assert.equal(received[0].op, OP_HANDSHAKE);
      assert.equal(received[0].body.client_id, "999888777");

      await ipc.setActivity({ details: "Working on demo", state: "Codex · 1 agent running" });
      assert.equal(received[1].body.cmd, "SET_ACTIVITY");
      assert.equal(received[1].body.args.activity.details, "Working on demo");

      await ipc.clearActivity();
      assert.equal(received[2].body.args.activity, null);

      ipc.close();
      assert.equal(ipc.isConnected(), false);
      assert.equal(closedCount, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
