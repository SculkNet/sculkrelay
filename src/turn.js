export const TURN_TTL_SECONDS = 3600;
const MAX_COTURN_URLS = 4;
const MIN_COTURN_SECRET_BYTES = 32;
const COTURN_URL_PATTERN = /^turns?:(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/;

const encoder = new TextEncoder();

export const hasCoturn = env => Boolean(env.COTURN_URLS && env.COTURN_SECRET);
export const hasCloudflareTurn = env => Boolean(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN);

export function coturnUrls(env) {
  if (encoder.encode(env.COTURN_SECRET).byteLength < MIN_COTURN_SECRET_BYTES) return null;
  const urls = String(env.COTURN_URLS).split(",").map(url => url.trim()).filter(Boolean);
  if (urls.length < 1 || urls.length > MAX_COTURN_URLS) return null;
  return urls.every(url => COTURN_URL_PATTERN.test(url)) ? urls : null;
}

// coturn use-auth-secret scheme.
export async function coturnServer(env, urls, profileId) {
  const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS}:${profileId}`;
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(env.COTURN_SECRET), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(username));
  return { urls, username, credential: btoa(String.fromCharCode(...new Uint8Array(mac))) };
}

export async function cloudflareServers(env) {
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
    if (!response.ok) return null;
    const { iceServers } = await response.json();
    return Array.isArray(iceServers) ? iceServers : null;
  } catch {
    return null;
  }
}
