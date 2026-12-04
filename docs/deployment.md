# Deployment

A lightweight signaling relay for SculkLink using Cloudflare Workers and Durable Objects (WebSocket Hibernation API). It implements the exact `GET /<topic>/ws` and `POST /<topic>` endpoints expected by `ServerlessSignalRelay`, stores no messages, and restricts topics to `sculklink-v1-*` with an 8 KB payload cap.

## Deploy

Requirements: Node.js 18+ and a free Cloudflare account.

```bash
npx wrangler login
npx wrangler deploy
```

Wrangler prints your deployed URL, for example:

```text
https://sculklink-relay.<your-subdomain>.workers.dev
```

## TURN fallback

Create a TURN key in the Cloudflare dashboard under Realtime > TURN Server. Save its ID and secret, then set the Worker secrets and deploy:

```bash
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
npx wrangler deploy
```

The Worker issues credentials valid for 24 hours after a single-use Minecraft session challenge. SculkLink sends its session proof to Mojang, not to the relay. The Worker verifies the proof with Mojang before issuing credentials. It applies per-IP and per-account rate limits.

Any authenticated Minecraft account can obtain credentials and use TURN for other traffic. Rate limits are approximate, apply separately in each Cloudflare location, and do not limit bandwidth. Monitor Cloudflare usage and configure spending controls. Existing credentials remain usable until they expire or are revoked. If the previous public endpoint was enabled, rotate the TURN key after deployment to invalidate credentials issued under it. Older SculkLink builds cannot use the authenticated endpoint and will fall back to STUN.

## Configure SculkLink

Set `signalRelayUrl` in `config/sculklink.json` on both host and joining clients:

```json
{
  "signalRelayUrl": "https://sculklink-relay.<your-subdomain>.workers.dev"
}
```
