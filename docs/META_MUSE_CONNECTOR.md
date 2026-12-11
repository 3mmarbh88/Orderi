# Meta Muse Connector for Orderi — Implementation Notes

## Status

This branch is an isolated preparation branch. Nothing is merged into `main`, and no Render service or WhatsApp session has been changed.

## Existing integration points verified

- The Orderi app repository already builds a separate Baileys bridge service through `bridge-service.ts` and `src/server/bridge/bridgeRouter.ts`.
- The bridge validates a real Orderi session before issuing a user-scoped Bridge token.
- The Bridge router exposes authenticated message retrieval at `GET /api/bridge/messages/since`.
- Private outbound messaging is already implemented at `POST /api/bridge/outreach/send`, but it is a direct side-effect endpoint and must not be exposed directly to Muse.
- The Bridge keeps encrypted WhatsApp auth state and encrypted recent-message/outreach state; the connector must not read or modify those files directly.
- The separate `orderi-server` repository has legacy order endpoints and a Supabase service-role client. Its current `/api/orders` handlers are not safe to expose to an external AI agent as-is: they do not authenticate per-captain requests, and their selected columns differ from the canonical schema in places.

## Product integration approach

Treat the consumer Meta Muse app's Custom Connector capability as the client integration. Do not assume that the consumer Muse app accepts an arbitrary MCP URL: available third-party guidance is inconsistent, and Meta's user-facing flow may instead ask Muse to build a connector against an HTTPS API or CLI. Therefore Orderi should provide a stable, documented HTTPS API and OpenAPI description first. A remote Streamable HTTP MCP endpoint can be added as a separate adapter only after confirming the exact client flow available in this Muse account.

## Required security model

1. Authenticate Muse independently; never give Muse an Orderi app session token, Bridge token, Supabase key, or WhatsApp credentials.
2. Bind every connector identity to exactly one Orderi captain/account on the server. Never accept a caller-supplied captain ID as authorization.
3. Default scopes: `orders:read`, `messages:read`, `orders:write:pending-approval`, `whatsapp:send:pending-approval`.
4. Reading is immediate but limited to the authenticated account and a bounded date/page window.
5. Mutations create an approval request only. They do not change order state or send WhatsApp messages.
6. Approval is a separate human-authenticated action in Orderi. Approval must bind to an immutable payload hash, destination, order ID, expiry, and one-time nonce.
7. The final send operation checks the approval, revalidates the account/license, checks idempotency, and only then calls the existing Bridge send function.
8. Every read/action request is rate-limited and audit-logged. Never log message bodies, bearer tokens, pairing codes, or secrets unnecessarily.
9. No delete-order, disconnect-session, pairing, or credential-management tools are exposed to Muse in the first release.

## Proposed API surface

- `GET /api/muse/v1/health`
- `GET /api/muse/v1/orders?status=&limit=&cursor=`
- `GET /api/muse/v1/orders/:id`
- `GET /api/muse/v1/messages?after=&limit=`
- `POST /api/muse/v1/approvals` — create a pending approval for an allowed order update or reply draft.
- `GET /api/muse/v1/approvals/:id` — inspect approval status.
- `POST /api/muse/v1/approvals/:id/execute` — callable only with a short-lived, one-time approval grant minted by the Orderi UI after explicit user confirmation.
- `GET /api/muse/openapi.json` — API contract for the Muse Custom Connector builder.

## First-release tools exposed to Muse

Read-only:
- dashboard summary
- list/search orders
- get order details
- recent WhatsApp group/private-reply events that the existing Bridge already exposes to this captain

Approval-gated:
- close/reopen an order
- prepare a private reply
- send the exact approved reply to the exact verified recipient

Not exposed:
- arbitrary SQL/database access
- raw Bridge token issuance
- WhatsApp pairing/disconnect
- bulk messaging/broadcast
- delete orders or messages
- changes to license, account, or Bridge session settings

## Deployment plan

1. Implement the connector API in the existing Orderi server codebase, reusing the current Bridge supervisor/router through server-side service functions.
2. Add a dedicated connector identity/OAuth authorization flow and persistent approval/audit tables with a migration.
3. Add unit/integration tests for tenant isolation, expired/replayed approvals, payload tampering, duplicate sends, and Bridge unavailable states.
4. Publish an OpenAPI document and verify it contains no secrets or internal-only endpoints.
5. Deploy to a separate Render preview service first; do not replace the existing Bridge service.
6. Connect Muse using the Custom Connector flow actually available in the user's Muse account; grant read and approval-gated write access only.
7. Test reads first, then a simulated approval, then one explicitly approved test reply.
8. Only after user review and successful tests, open a PR for merge. Do not merge or alter production credentials automatically.

## Important implementation blocker to resolve before enabling writes

The current Bridge outreach route accepts a message payload and immediately sends it. It has no native human-approval state. The connector must introduce a server-side approval ledger and one-time execution grant before it can safely invoke this route. Do not simply proxy `/api/bridge/outreach/send` to Muse.


## Orderi Filter Settings are the source of truth for all replies

This is a confirmed product requirement: Muse must NOT invent, paraphrase, or substitute its own WhatsApp reply text. It must use the captain's saved Orderi `OrderFilter` settings.

Relevant existing fields verified in `src/types.ts` and `src/components/FilterSettings.tsx`:

- `customResponseTemplate`: the configured quick WhatsApp reply used when accepting/reserving an order. The current UI supports the `{area}` placeholder.
- `broadcastReplayTemplate`: the configured completion/“تم” replay template. The current UI supports `{doneText}`, `{quote}`, `{from}`, and `{to}`.
- `broadcastDefaultDoneText`: the configured completion marker (default currently shown as `(تم) ✅`).
- `broadcastIncludeQuote`: whether the original advertisement should be quoted in the completion reply.
- `allowAccessibilityAutoOutreach`, `whatsAppBridgeEnabled`, and `preferBridgeOutreach`: channel/behavior settings that must be respected by the app's existing policy; Muse must not override them.

Required behavior:

1. The connector reads these settings server-side for the authenticated captain only. It must never accept a template string or captain ID from Muse as authoritative.
2. For an accept/reserve reply, render the exact saved `customResponseTemplate`, replacing only supported placeholders such as `{area}` with trusted Orderi order/location data.
3. For a completion reply, render the exact saved `broadcastReplayTemplate`, replacing only the documented placeholders with trusted Orderi values and honoring `broadcastDefaultDoneText` and `broadcastIncludeQuote`.
4. Preserve the user's configured wording, punctuation, emojis, line breaks, and quote behavior. Do not add AI-generated introductions, explanations, signatures, or extra sentences.
5. Muse may explain or recommend which existing Orderi template applies, but it may not change the actual outgoing text. If a needed template is empty, unsupported, or ambiguous, stop and ask the user to configure it in Orderi rather than making up a reply.
6. Show the fully rendered exact text, recipient, group/private destination, and order reference in the Orderi approval screen. The approval is for that exact payload only; editing any character invalidates it and requires a new approval.
7. After explicit approval, send the exact rendered payload through the existing Bridge outreach mechanism, with idempotency protection and delivery-result logging.
8. Do not use the completion template as an acceptance reply or vice versa. Keep the two flows distinct and follow the existing Orderi action semantics.
9. The connector is read-only with respect to Filter Settings in the first release. Muse can read the applicable templates but cannot edit them; the user changes templates in Orderi's Filter Settings.

Acceptance tests:
- A custom `{area}` acceptance template is sent byte-for-byte after placeholder substitution and approval.
- A completion template uses the saved done text, quote preference, and from/to placeholders exactly.
- Muse cannot override the saved template by passing a different `message` field.
- A changed template, recipient, order, or rendered message invalidates any pending approval.
- Missing template or missing required placeholder data blocks sending and returns a clear error.
