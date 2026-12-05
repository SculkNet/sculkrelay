// playerCertificateKeys from https://api.minecraftservices.com/publickeys. MOJANG_CERT_KEYS overrides them.
const PINNED_MOJANG_KEYS = [
  "MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAylB4B6m5lz7jwrcFz6Fd/fnfUhcvlxsTSn5kIK/2aGG1C3kMy4VjhwlxF6BFUSnfxhNswPjh3ZitkBxEAFY25uzkJFRwHwVA9mdwjashXILtR6OqdLXXFVyUPIURLOSWqGNBtb08EN5fMnG8iFLgEJIBMxs9BvF3s3/FhuHyPKiVTZmXY0WY4ZyYqvoKR+XjaTRPPvBsDa4WI2u1zxXMeHlodT3lnCzVvyOYBLXL6CJgByuOxccJ8hnXfF9yY4F0aeL080Jz/3+EBNG8RO4ByhtBf4Ny8NQ6stWsjfeUIvH7bU/4zCYcYOq4WrInXHqS8qruDmIl7P5XXGcabuzQstPf/h2CRAUpP/PlHXcMlvewjmGU6MfDK+lifScNYwjPxRo4nKTGFZf/0aqHCh/EAsQyLKrOIYRE0lDG3bzBh8ogIMLAugsAfBb6M3mqCqKaTMAf/VAjh5FFJnjS+7bE+bZEV0qwax1CEoPPJL1fIQjOS8zj086gjpGRCtSy9+bTPTfTR/SJ+VUB5G2IeCItkNHpJX2ygojFZ9n5Fnj7R9ZnOM+L8nyIjPu3aePvtcrXlyLhH/hvOfIOjPxOlqW+O5QwSFP4OEcyLAUgDdUgyW36Z5mB285uKW/ighzZsOTevVUG2QwDItObIV6i8RCxFbN2oDHyPaO5j1tTaBNyVt8CAwEAAQ==",
  "MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAt4t9NPuu7cktclnaH7eZj0omkLcJHeLz5MKsyJEntHZ0INtuBjSSul3Pp3pBeJN8k3ADdcdBLUN90bcAi7WsQqTx3Ft363q3W7TbM8j2iTEdp/0uVspoRt/DP1tkaWFs/w2WwUv9jbVoBUzfUc4pSTIxRwdjmqjZQfvjwKNDbOx3IhP2H0WXodbISejPi1wBZqNW4m1rnZAXp/EpUguxA8mobCa4vUCBkyFDyXdl69/wUSJHyCPmgcMJ364OlAhIqtwVPShBZObvrK/f0BYk6ShJD3N7TFDatSYsIIdcTKRknaIm91s+EsMrdB9U4Yw+ZJ/pyCB4S3vk8zfDCnb0DWIxYH3/EMzaxl77djmTmMzi/JDITup5z3jfWtRZmrAhU2/+W5IO5hEpo3/bCS9PXIY5xb41Lmp2ZO8dXKtyD66Chchy0W129n8vPl2GIruOdrxsjZAHnneyAb9jm0uaGaphwnEnuecX/qgHY6ZMtayvLLsPst8PO6R1vufMy8WqjK+j7LnC1krL7CPDg0NEhyQTmw5l+NCNjSlvB1juM9V4PARg0bYCOkGXm7ydRCjSSH8CJXZpwnd5cBB5WKAX3KPzutRgMi/LFwNSMZzFuUyXaYOZPpD259yqph1LmGqegEdDriACVU+dVEONFMm8eIuBofe7ljmsAFKW9BINwK0CAwEAAQ==",
];

const TOKEN_LIFETIME_MS = 3600000;
const MIN_SECRET_BYTES = 32;
const MAX_TOKEN_CHARS = 512;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const encoder = new TextEncoder();

let mojangCache;
let hmacCache;

export function decodeBase64(value) {
  if (typeof value !== "string" || value.length === 0 || !BASE64_PATTERN.test(value)) return null;
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

function encodeBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeBase64Url(value) {
  if (!BASE64URL_PATTERN.test(value) || value.length % 4 === 1) return null;
  const standard = value.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(standard + "=".repeat((4 - standard.length % 4) % 4)), char => char.charCodeAt(0));
}

function importRsaKey(spki, hash) {
  return crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash }, false, ["verify"]);
}

function mojangKeys(env) {
  const source = env.MOJANG_CERT_KEYS || PINNED_MOJANG_KEYS.join(",");
  if (mojangCache?.source !== source) {
    const keys = Promise.all(source.split(",").map(entry => importRsaKey(decodeBase64(entry.trim()), "SHA-1")));
    mojangCache = { source, keys };
    keys.catch(() => { mojangCache = undefined; });
  }
  return mojangCache.keys;
}

// Mojang signs uuid msb | lsb | expiry millis | key SPKI, all big endian.
async function isCertified(env, profileId, keyExpiresAt, publicKey, keySignature) {
  const signed = new Uint8Array(24 + publicKey.byteLength);
  const hex = profileId.replaceAll("-", "");
  const view = new DataView(signed.buffer);
  view.setBigUint64(0, BigInt("0x" + hex.slice(0, 16)));
  view.setBigUint64(8, BigInt("0x" + hex.slice(16)));
  view.setBigInt64(16, BigInt(keyExpiresAt));
  signed.set(publicKey, 24);
  for (const key of await mojangKeys(env)) {
    if (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, keySignature, signed)) return true;
  }
  return false;
}

export async function verifyIdentity(env, { profileId, keyExpiresAt, publicKey, keySignature, signature, message }) {
  if (keyExpiresAt <= Date.now()) return false;
  if (!(await isCertified(env, profileId, keyExpiresAt, publicKey, keySignature))) return false;
  let playerKey;
  try {
    playerKey = await importRsaKey(publicKey, "SHA-256");
  } catch {
    return false;
  }
  return crypto.subtle.verify("RSASSA-PKCS1-v1_5", playerKey, signature, encoder.encode(message));
}

export function hasTokenSecret(env) {
  return typeof env.RELAY_TOKEN_SECRET === "string"
    && encoder.encode(env.RELAY_TOKEN_SECRET).byteLength >= MIN_SECRET_BYTES;
}

function hmacKey(env) {
  const secret = env.RELAY_TOKEN_SECRET;
  if (hmacCache?.secret !== secret) {
    const key = crypto.subtle.importKey(
      "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    hmacCache = { secret, key };
  }
  return hmacCache.key;
}

export async function issueToken(env, sub, keyExpiresAt) {
  const exp = Math.min(Date.now() + TOKEN_LIFETIME_MS, keyExpiresAt);
  const payload = encodeBase64Url(encoder.encode(JSON.stringify({ v: 2, sub, exp })));
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(env), encoder.encode(payload));
  return { token: `${payload}.${encodeBase64Url(new Uint8Array(mac))}`, expiresAt: exp };
}

export async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7);
  if (token.length > MAX_TOKEN_CHARS) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const mac = decodeBase64Url(parts[1]);
  if (!mac) return null;
  if (!(await crypto.subtle.verify("HMAC", await hmacKey(env), mac, encoder.encode(parts[0])))) return null;
  const bytes = decodeBase64Url(parts[0]);
  if (!bytes) return null;
  let claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  const { v, sub, exp } = claims ?? {};
  if (v !== 2 || typeof sub !== "string" || !UUID_PATTERN.test(sub)) return null;
  if (!Number.isSafeInteger(exp) || exp <= Date.now()) return null;
  return { sub, exp };
}
