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
| `TURN_KEY_ID` | For Cloudflare TURN | TURN key ID. |
| `TURN_KEY_API_TOKEN` | For Cloudflare TURN | TURN key API token. |
| `COTURN_URLS` | For coturn | Variable, not a secret. 1 to 4 comma separated `turn:` or `turns:` URLs. |
| `COTURN_SECRET` | For coturn | Secret shared with your coturn server. At least 32 bytes. |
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

Without these secrets or the [coturn settings](#own-turn-server-coturn), `/v2/turn` returns `503`.

Any signed-in Minecraft account can get credentials and use TURN for other traffic, and rate limits do not cap bandwidth. Monitor Cloudflare usage and set spending controls.

Credentials work until they expire or are revoked. A v1 relay issued them for up to 24 hours, so rotate the TURN key when you upgrade.

## Own TURN server (coturn)

The relay can issue credentials for your own coturn server. Add the URLs to `wrangler.toml`:

```toml
[vars]
COTURN_URLS = "turn:turn.example.com:3478,turns:turn.example.com:5349"
```

Generate a secret with `openssl rand -base64 32`, then store it and deploy:

```bash
npx wrangler secret put COTURN_SECRET
npx wrangler deploy
```

Set the matching options in `turnserver.conf`:

```ini
use-auth-secret
static-auth-secret=<the COTURN_SECRET value>
realm=turn.example.com
```

A `turns:` URL also needs a TLS certificate on the coturn server. The secret stays on the relay and the coturn server and never reaches players. Players get a username with an expiry time and a password derived from the secret, both valid for 1 hour.

Both `COTURN_URLS` and `COTURN_SECRET` must be set. An invalid URL list or a short secret makes `/v2/turn` return `503`.

coturn and Cloudflare TURN can run together. `/v2/turn` then returns your server first. If the Cloudflare request fails, it returns your server only.

Any signed-in Minecraft account can get credentials. Use `denied-peer-ip` to block your private networks, and `total-quota` and `bps-capacity` to limit use.

## Local development

Put test values in `.dev.vars`, which Git ignores, and run `npx wrangler dev --local`.

## Configure SculkLink

Set `signalRelayUrl` in `config/sculklink.json` on both host and joining clients:

```json
{
  "signalRelayUrl": "https://sculklink-relay.<your-subdomain>.workers.dev"
}
```

## For modpack makers

Deploy this Worker to your own Cloudflare account, then ship `signalRelayUrl` in the pack's `config/sculklink.json`. All players who play together must use the same relay.
