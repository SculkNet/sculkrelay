import { DurableObject } from "cloudflare:workers";

const TOPIC_PATTERN = /^sculklink-v1-[0-9a-f]{24}$/;
const MAX_PAYLOAD_BYTES = 8192;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);

    if ((url.pathname === "/turn-challenge" || url.pathname === "/turn-credentials") && request.method === "POST") {
      if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) {
        return new Response("TURN is not configured\n", { status: 503 });
      }
      const ip = request.headers.get("CF-Connecting-IP");
      if (!ip || !(await env.TURN_RATE_LIMIT.limit({ key: ip })).success) {
        return new Response("Rate limit exceeded\n", { status: 429 });
      }
      try {
        if (url.pathname === "/turn-challenge") {
          const challenge = crypto.randomUUID().replaceAll("-", "");
          const stub = env.TOPICS.get(env.TOPICS.idFromName(`turn-${challenge}`));
          await stub.fetch("https://internal/turn-create", { method: "POST" });
          return Response.json({ challenge }, { headers: { "Cache-Control": "no-store" } });
        }
        if (Number(request.headers.get("Content-Length") || "0") > 1024) {
          return new Response("Invalid request\n", { status: 400 });
        }
        const body = await request.text();
        if (body.length > 1024) return new Response("Invalid request\n", { status: 400 });
        const { challenge, username } = JSON.parse(body);
        if (typeof challenge !== "string" || !/^[0-9a-f]{32}$/.test(challenge)
            || typeof username !== "string" || !/^[A-Za-z0-9_]{1,16}$/.test(username)) {
          return new Response("Invalid request\n", { status: 400 });
        }
        const stub = env.TOPICS.get(env.TOPICS.idFromName(`turn-${challenge}`));
        const consumed = await stub.fetch("https://internal/turn-consume", { method: "POST" });
        if (!consumed.ok) return new Response("Challenge expired\n", { status: 401 });
        const verifyUrl = new URL("https://sessionserver.mojang.com/session/minecraft/hasJoined");
        verifyUrl.searchParams.set("username", username);
        verifyUrl.searchParams.set("serverId", challenge);
        const verified = await fetch(verifyUrl, { signal: AbortSignal.timeout(8000) });
        if (!verified.ok) return new Response("Minecraft authentication failed\n", { status: 401 });
        const profile = await verified.json();
        if (typeof profile.id !== "string" || !/^[0-9a-f]{32}$/i.test(profile.id)) {
          return new Response("Minecraft authentication failed\n", { status: 401 });
        }
        if (!(await env.TURN_ACCOUNT_RATE_LIMIT.limit({ key: profile.id.toLowerCase() })).success) {
          return new Response("Rate limit exceeded\n", { status: 429 });
        }
        const response = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ ttl: 86400 })
          }
        );
        if (!response.ok) return new Response("TURN credentials unavailable\n", { status: 502 });
        return new Response(response.body, {
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
        });
      } catch {
        return new Response("TURN credentials unavailable\n", { status: 502 });
      }
    }

    if (segments.length === 0) {
      return new Response("SculkLink signaling relay\n", { status: 200 });
    }

    const topic = segments[0];
    if (!TOPIC_PATTERN.test(topic)) {
      return new Response("Invalid topic\n", { status: 400 });
    }

    const id = env.TOPICS.idFromName(topic);
    const stub = env.TOPICS.get(id);

    if (request.method === "GET" && segments.length === 2 && segments[1] === "ws") {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade\n", { status: 426 });
      }
      return stub.fetch(request);
    }

    if (request.method === "POST" && segments.length === 1) {
      const contentLength = Number(request.headers.get("Content-Length") || "0");
      if (contentLength > MAX_PAYLOAD_BYTES) {
        return new Response("Payload too large\n", { status: 413 });
      }
      return stub.fetch(request);
    }

    return new Response("Not found\n", { status: 404 });
  }
};

export class TopicRoom extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/turn-create" && request.method === "POST") {
      await this.ctx.storage.put("turnExpires", Date.now() + 60000);
      await this.ctx.storage.setAlarm(Date.now() + 60000);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/turn-consume" && request.method === "POST") {
      const valid = await this.ctx.storage.transaction(async txn => {
        const expires = await txn.get("turnExpires");
        await txn.delete("turnExpires");
        return typeof expires === "number" && expires > Date.now();
      });
      return new Response(null, { status: valid ? 204 : 401 });
    }
    const topic = url.pathname.split("/").filter(Boolean)[0] || "";

    if (request.method === "GET") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ event: "open", topic }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === "POST") {
      const body = await request.text();
      if (body.length === 0 || body.length > MAX_PAYLOAD_BYTES) {
        return new Response("Invalid payload size\n", { status: 400 });
      }

      const frame = JSON.stringify({
        event: "message",
        topic,
        message: body
      });

      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(frame);
        } catch {
          try {
            ws.close(1011, "send failed");
          } catch {
            // Socket already closed.
          }
        }
      }

      return new Response("ok\n", { status: 200 });
    }

    return new Response("Method not allowed\n", { status: 405 });
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }

  webSocketMessage() {
    // Clients only receive signaling frames over WebSocket; publishes use HTTP POST.
  }

  webSocketClose(ws) {
    try {
      ws.close();
    } catch {
      // Socket already closed.
    }
  }
}
