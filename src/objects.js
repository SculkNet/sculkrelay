import { DurableObject } from "cloudflare:workers";

const CHALLENGE_LIFETIME_MS = 60000;
const MAX_SOCKETS = 3;
const FLOOD_WINDOW_MS = 10000;
const FLOOD_MAX_MESSAGES = 60;
const CLOSE_REPLACED = 4001;
const CLOSE_EXPIRED = 4401;

// deleteAll() alone leaves the alarm behind.
async function clearStorage(storage) {
  await storage.deleteAlarm();
  await storage.deleteAll();
}

export class AuthChallenge extends DurableObject {
  async create() {
    const expires = Date.now() + CHALLENGE_LIFETIME_MS;
    await this.ctx.storage.put("expires", expires);
    await this.ctx.storage.setAlarm(expires);
  }

  async consume() {
    const expires = await this.ctx.storage.transaction(async txn => {
      const value = await txn.get("expires");
      if (value !== undefined) await txn.delete("expires");
      return value;
    });
    if (expires === undefined) return false;
    await clearStorage(this.ctx.storage);
    return expires > Date.now();
  }

  async alarm() {
    await clearStorage(this.ctx.storage);
  }
}

export class Inbox extends DurableObject {
  windowStart = 0;
  windowCount = 0;

  async fetch(request) {
    const exp = Number(request.headers.get("X-Token-Expires"));
    const live = this.liveSockets().sort((a, b) => a.state.connectedAt - b.state.connectedAt);
    // Strictly increasing, so two sockets in the same millisecond still have an order.
    const connectedAt = Math.max(Date.now(), (live.at(-1)?.state.connectedAt ?? 0) + 1);
    while (live.length >= MAX_SOCKETS) {
      this.closeSocket(live.shift().ws, CLOSE_REPLACED, "replaced");
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ exp, connectedAt });
    server.send(JSON.stringify({ event: "open" }));
    await this.scheduleExpiry();
    return new Response(null, { status: 101, webSocket: client });
  }

  deliver(frame) {
    const now = Date.now();
    if (now - this.windowStart >= FLOOD_WINDOW_MS) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    if (this.windowCount >= FLOOD_MAX_MESSAGES) return;
    this.windowCount++;
    for (const { ws, state } of this.liveSockets()) {
      if (state.exp <= now) {
        this.closeSocket(ws, CLOSE_EXPIRED, "token expired");
        continue;
      }
      try {
        ws.send(frame);
      } catch {
        this.closeSocket(ws, 1011, "send failed");
      }
    }
  }

  async alarm() {
    const now = Date.now();
    for (const { ws, state } of this.liveSockets()) {
      if (state.exp <= now) this.closeSocket(ws, CLOSE_EXPIRED, "token expired");
    }
    await this.scheduleExpiry();
  }

  webSocketMessage() {}

  webSocketClose(ws) {
    this.closeSocket(ws);
  }

  webSocketError(ws) {
    this.closeSocket(ws, 1011, "socket error");
  }

  // getWebSockets() can still list a socket that we already closed.
  liveSockets() {
    return this.ctx.getWebSockets()
      .map(ws => ({ ws, state: ws.deserializeAttachment() }))
      .filter(({ ws, state }) => state && !state.closed && ws.readyState === WebSocket.OPEN);
  }

  closeSocket(ws, code, reason) {
    try {
      ws.serializeAttachment({ ...ws.deserializeAttachment(), closed: true });
      ws.close(code, reason);
    } catch {
      // The socket is already closed.
    }
  }

  async scheduleExpiry() {
    const expiries = this.liveSockets().map(({ state }) => state.exp);
    if (expiries.length > 0) await this.ctx.storage.setAlarm(Math.min(...expiries));
    else await clearStorage(this.ctx.storage);
  }
}
