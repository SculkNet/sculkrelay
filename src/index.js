import { UUID_PATTERN, authenticate, decodeBase64, hasTokenSecret, issueToken, verifyIdentity } from "./auth.js";
import { invalidRequest, json, rateLimited, readJsonObject, text, tooLarge } from "./http.js";

export { AuthChallenge, Inbox } from "./objects.js";

const V1_PATH_PATTERN = /^\/(?:turn-challenge|turn-credentials|sculklink-v1-[0-9a-f]{24}(?:\/ws)?)\/?$/;
const CHALLENGE_PATTERN = /^[0-9a-f]{32}$/;
const MAX_SESSION_REQUEST_BYTES = 4096;
const MAX_SEND_REQUEST_BYTES = 16384;
const MAX_MESSAGE_BYTES = 10240;
const MAX_RECIPIENTS = 64;
const TURN_TTL_SECONDS = 3600;

const ROUTES = {
  "/v2/auth/challenge": { method: "POST", handler: createChallenge },
  "/v2/auth/session": { method: "POST", handler: createSession },
  "/v2/inbox/ws": { method: "GET", handler: openInbox },
  "/v2/send": { method: "POST", handler: sendMessage },
  "/v2/turn": { method: "POST", handler: createTurnCredentials }
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/" && request.method === "GET") return text("SculkLink signaling relay\n", 200);
    if (V1_PATH_PATTERN.test(url.pathname)) return text("SculkLink update required", 410);
    if (!Object.hasOwn(ROUTES, url.pathname)) return text("Not found\n", 404);
    const route = ROUTES[url.pathname];
    if (request.method !== route.method) return text("Method not allowed\n", 405);
    if (!hasTokenSecret(env)) return text("Relay is not configured\n", 503);
    try {
      return await route.handler(request, env, url);
    } catch (error) {
      console.error("Request failed", url.pathname, error);
      return text("Internal error\n", 500);
    }
  }
};

async function allows(limiter, key) {
  return Boolean(key) && (await limiter.limit({ key })).success;
}

const clientIp = request => request.headers.get("CF-Connecting-IP");

function challengeStub(env, challenge) {
  return env.CHALLENGES.get(env.CHALLENGES.idFromName(`challenge:${challenge}`));
}

function inboxStub(env, profileId) {
  return env.INBOXES.get(env.INBOXES.idFromName(`inbox:${profileId}`));
}

async function createChallenge(request, env) {
  if (!(await allows(env.AUTH_CHALLENGE_RATE_LIMIT, clientIp(request)))) return rateLimited();
  const challenge = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  await challengeStub(env, challenge).create();
  return json({ challenge });
}

async function createSession(request, env, url) {
  if (!(await allows(env.AUTH_SESSION_RATE_LIMIT, clientIp(request)))) return rateLimited();
  const { value, error } = await readJsonObject(request, MAX_SESSION_REQUEST_BYTES,
    ["profileId", "keyExpiresAt", "publicKey", "keySignature", "challenge", "signature"]);
  if (error) return error;
  const { profileId, keyExpiresAt, challenge } = value;
  const publicKey = decodeBase64(value.publicKey);
  const keySignature = decodeBase64(value.keySignature);
  const signature = decodeBase64(value.signature);
  if (typeof profileId !== "string" || !UUID_PATTERN.test(profileId)
      || !Number.isSafeInteger(keyExpiresAt) || keyExpiresAt <= 0
      || typeof challenge !== "string" || !CHALLENGE_PATTERN.test(challenge)
      || !publicKey || !keySignature || !signature) {
    return invalidRequest();
  }
  const verified = await verifyIdentity(env, {
    profileId,
    keyExpiresAt,
    publicKey,
    keySignature,
    signature,
    message: `sculklink-relay-auth-v2\n${url.origin}\n${challenge}\n${profileId}`
  });
  if (!verified || !(await challengeStub(env, challenge).consume())) return text("Authentication failed", 401);
  // Checked last, so others cannot use up a profile's limit.
  if (!(await allows(env.AUTH_PROFILE_RATE_LIMIT, profileId))) return rateLimited();
  return json(await issueToken(env, profileId, keyExpiresAt));
}

async function openInbox(request, env) {
  const session = await authenticate(request, env);
  if (!session) return text("Unauthorized", 401);
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
    return text("Expected WebSocket upgrade\n", 426);
  }
  // Do not forward the token to the Inbox.
  return inboxStub(env, session.sub).fetch("https://internal/ws", {
    headers: { Upgrade: "websocket", "X-Token-Expires": String(session.exp) }
  });
}

async function sendMessage(request, env) {
  const session = await authenticate(request, env);
  if (!session) return text("Unauthorized", 401);
  const { value, error } = await readJsonObject(request, MAX_SEND_REQUEST_BYTES, ["to", "body"]);
  if (error) return error;
  const { to, body } = value;
  if (!Array.isArray(to) || to.length < 1 || to.length > MAX_RECIPIENTS
      || !to.every(id => typeof id === "string" && UUID_PATTERN.test(id) && id !== session.sub)
      || new Set(to).size !== to.length
      || typeof body !== "string") {
    return invalidRequest();
  }
  if (new TextEncoder().encode(body).byteLength > MAX_MESSAGE_BYTES) return tooLarge();

  const senderChecks = await Promise.all(to.map(() => allows(env.SEND_SENDER_RATE_LIMIT, session.sub)));
  if (!senderChecks.every(Boolean)) return rateLimited();
  // Skip recipients over the pair limit instead of failing the whole request.
  const pairChecks = await Promise.all(to.map(id => allows(env.SEND_PAIR_RATE_LIMIT, `${session.sub}:${id}`)));
  const recipients = to.filter((_, index) => pairChecks[index]);
  if (recipients.length === 0) return rateLimited();

  const frame = JSON.stringify({ event: "message", from: session.sub, ts: Date.now(), body });
  // Delivery failures are hidden, so the response does not show who is online.
  await Promise.allSettled(recipients.map(async id => inboxStub(env, id).deliver(frame)));
  return json({ ok: true }, 202);
}

async function createTurnCredentials(request, env) {
  const session = await authenticate(request, env);
  if (!session) return text("Unauthorized", 401);
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return text("TURN is not configured\n", 503);
  if (!(await allows(env.TURN_RATE_LIMIT, clientIp(request)))
      || !(await allows(env.TURN_ACCOUNT_RATE_LIMIT, session.sub))) {
    return rateLimited();
  }
  const unavailable = () => text("TURN credentials unavailable\n", 502);
  try {
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
        signal: AbortSignal.timeout(8000)
      }
    );
    if (!response.ok) return unavailable();
    const { iceServers } = await response.json();
    if (!Array.isArray(iceServers)) return unavailable();
    return json({ iceServers });
  } catch {
    return unavailable();
  }
}
