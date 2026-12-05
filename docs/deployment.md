# Deployment

The relay runs on Cloudflare Workers with Durable Objects (WebSocket Hibernation API). It serves SculkLink protocol v2 and stores no messages.

## Upgrading from v1

v1 clients stop working, so players must update SculkLink. The v1 routes (`/turn-challenge`, `/turn-credentials`, `/sculklink-v1-<id>` and `/sculklink-v1-<id>/ws`) return `410 SculkLink update required`.

The `v2` migration in `wrangler.toml` deletes the `TopicRoom` Durable Object class and its data. You cannot roll back to a v1 Worker afterwards.

## Deploy

Requirements: Node.js 18 or later, a recent Wrangler release and a Cloudflare account.

Set `RELAY_TOKEN_SECRET` and deploy:

```bash
npx wrangler login
openssl rand -base64 32 | npx wrangler secret put RELAY_TOKEN_SECRET
npx wrangler deploy
```

Wrangler prints the deployed URL, for example `https://sculklink-relay.<your-subdomain>.workers.dev`.

## Secrets and variables

| Name | Required | Purpose |
| --- | --- | --- |
| `RELAY_TOKEN_SECRET` | Yes | Signs session tokens. At least 32 bytes. Without it, every `/v2` route returns `503`. |
| `TURN_KEY_ID` | For TURN | TURN key ID. |
| `TURN_KEY_API_TOKEN` | For TURN | TURN key API token. |
| `MOJANG_CERT_KEYS` | No | Comma separated base64 X.509 SPKI keys. Replaces the built in Mojang keys. |

Changing `RELAY_TOKEN_SECRET` invalidates all tokens, and clients sign in again. Open sockets stay until their token expires.

The Worker has the Mojang `playerCertificateKeys` built in. If Mojang rotates them, sign-in fails with `401`. Set `MOJANG_CERT_KEYS` to the new values from `https://api.minecraftservices.com/publickeys`.

## Routes

| Route | Authentication | Purpose |
| --- | --- | --- |
| `GET /` | None | Text banner. |
| `POST /v2/auth/challenge` | None | One-use challenge, valid for 60 seconds. |
| `POST /v2/auth/session` | Profile certificate and signature | Token valid for up to 1 hour, never longer than the certificate. |
| `GET /v2/inbox/ws` | Bearer token | WebSocket for messages to the signed-in profile. |
| `POST /v2/send` | Bearer token | One message of up to 10240 bytes to 1 to 64 profiles. |
| `POST /v2/turn` | Bearer token | TURN servers with credentials valid for 1 hour. |

The login signature covers the request origin, so clients must use that exact origin as the relay URL.

An inbox keeps up to 3 sockets, and a new one closes the oldest with code `4001`. An expired token closes its socket with code `4401`.

## Rate limits

| Limit | Key | Per 60 seconds |
| --- | --- | --- |
| `AUTH_CHALLENGE_RATE_LIMIT` | Client IP | 20 |
| `AUTH_SESSION_RATE_LIMIT` | Client IP | 20 |
| `AUTH_PROFILE_RATE_LIMIT` | Profile, after a verified login | 6 |
| `SEND_SENDER_RATE_LIMIT` | Sender, counted per recipient | 300 |
| `SEND_PAIR_RATE_LIMIT` | Sender and recipient | 30 |
| `TURN_RATE_LIMIT` | Client IP | 10 |
| `TURN_ACCOUNT_RATE_LIMIT` | Profile | 5 |

`/v2/send` skips recipients over the pair limit. It returns `429` at the sender limit, or when no recipient is left. Each inbox also drops messages beyond 60 per 10 seconds. Cloudflare rate limits are approximate and counted per location.

## TURN fallback

Create a TURN key in the Cloudflare dashboard under Realtime > TURN Server, then store its ID and secret:

```bash
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

Without these secrets, `/v2/turn` returns `503`.

Any signed-in Minecraft account can get credentials and use TURN for other traffic, and rate limits do not cap bandwidth. Monitor Cloudflare usage and set spending controls.

Credentials work until they expire or are revoked. A v1 relay issued them for up to 24 hours, so rotate the TURN key when you upgrade.

## Local development

Put test values in `.dev.vars`, which Git ignores, and run `npx wrangler dev --local`.

## Configure SculkLink

Set `signalRelayUrl` in `config/sculklink.json` on both host and joining clients:

```json
{
  "signalRelayUrl": "https://sculklink-relay.<your-subdomain>.workers.dev"
}
```
