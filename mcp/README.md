# Claude connector Worker

A small Worker that lets the owner's Claude chat read the leads reserved for outreach and leave a status report.
Claude saves Gmail drafts with its own Gmail connector. This Worker never sends mail and changes nothing by itself:
a report waits in the hub (Today, "Waiting for your OK") until the owner presses Apply.

How sign-in works: Claude opens `/authorize`, the Worker sends the owner to the hub (`/admin/connect/claude`), the owner
presses Allow, the hub returns a link signed with `CONNECTOR_SECRET` that expires in two minutes, and `/callback`
finishes the sign-in. The tools call the hub with the same secret.

## Owner steps (once)
1. Create a KV namespace (Cloudflare, Storage and databases, KV) and put its id in `wrangler.jsonc` (`OAUTH_KV`).
2. Choose a long random value and set it on BOTH Workers as `CONNECTOR_SECRET`:
   this Worker (`npx wrangler secret put CONNECTOR_SECRET`) and the hub service. On the hub service also set
   `CLAUDE_CONNECTOR_URL` to this Worker's address.
3. Check `HUB_URL` in `wrangler.jsonc`, then `cd mcp && npm install && npx wrangler deploy`.
4. In claude.ai, Settings, Connectors, add a custom connector with `<worker address>/mcp`, and press Allow in the hub.
5. In the hub (Today, Claude connector) switch the connector on.

Not tested against a live Claude yet: the OAuth handshake only runs once deployed.
