# Webhooks

A webhook sends a short HTTP `POST` to an address of yours whenever something happens to pages you can see: a page
is created, changed, moved, deleted or restored, its content or properties change, somebody comments, or a site was
published.

## Setting one up

Through the API, with a session in the web app or an access token:

```
POST /api/v1/webhooks
{ "name": "Docs bot", "url": "https://hooks.example.com/twigpage", "events": ["page.updated", "comment.created"],
  "scopeId": null }
```

- `events`: any of `page.created`, `page.updated`, `page.moved`, `page.deleted`, `page.restored`,
  `page.content_changed`, `properties.changed`, `comment.created`, `comment.resolved`, `publish.finished`.
- `scopeId`: a page (that page and everything below it) or a space. `null` means everything.
- The answer contains the `secret` **once**. Keep it; `POST /api/v1/webhooks/<id>/secret` replaces it.
- `PATCH /api/v1/webhooks/<id>` changes the fields that are given. `events` is the complete new list; with the old one in
  `before: { "events": [...] }`, the request is refused with `conflict` if somebody has changed it since.
- `POST /api/v1/webhooks/<id>/test` sends a test event at once and shows the receiver's answer.

A webhook belongs to the person who created it and only reports pages that person may see at the moment the event is
sent. Administrators see all webhooks and can rename, test, switch off and delete them. Only the owner sees the full
address and can change the address, events, scope and secret: the address may contain a secret of the receiver, and the
events carry what the owner may see.

## What arrives

```http
POST /twigpage HTTP/1.1
Content-Type: application/json
X-Twigpage-Event: page.updated
X-Twigpage-Delivery: 0190f2c4-8f1e-7c3a-9d52-5b1f7e0a6c11
X-Twigpage-Signature: t=1767225600,v1=5f2b…

{
  "id": "0190f2c4-8f1e-7c3a-9d52-5b1f7e0a6c11",
  "event": "page.updated",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "actor": { "id": "…", "name": "Alex Example", "agent": false },
  "page": { "id": "…", "title": "Release notes", "url": "https://wiki.example.com/p/release-notes-…", "spaceId": "…",
            "parentId": "…", "deleted": false },
  "changes": { "fields": ["title"] }
}
```

The body never contains page content: load it through the API with your own token if you need it. `changes` depends
on the event: changed `fields`, `properties` (id and name), `threadId` and `commentId`, the old place of a moved page
(`from`), the number of pages deleted or restored with a page, or the publishing run. `actor.agent` is `true` for
changes made with a token (API or MCP).

`page.url` is the address people open. It carries the title, so it changes when the page is renamed; every earlier
address keeps working. To recognise a page, use `page.id`.

Answer with any `2xx` status within **10 seconds**. Everything else counts as a failure: other statuses, timeouts and
redirects (they are never followed; save the final address instead). The answer body is read up to 16 KB and then
ignored.

## Checking the signature

`X-Twigpage-Signature` holds a Unix time `t` and `v1`, the HMAC-SHA256 of `"<t>.<raw body>"` with the secret, in
hex. Check it against the raw bytes of the body (before parsing JSON), compare in constant time, and refuse old
timestamps so that a recorded request cannot be replayed:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

export function verify(secret, header, rawBody, toleranceSeconds = 300) {
  const parts = Object.fromEntries(header.split(',').map((part) => part.split('=')))
  const expected = createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex')
  const fresh = Math.abs(Date.now() / 1000 - Number(parts.t)) <= toleranceSeconds
  return fresh && parts.v1?.length === expected.length && timingSafeEqual(Buffer.from(parts.v1), Buffer.from(expected))
}
```

## Delivery

- Every event is stored together with the change that caused it, and deliveries are created from these stored events.
  A crash or restart loses nothing, and a change that was rolled back sends nothing.
- Deliveries are sent **at least once**. Rarely, the same delivery arrives twice: use `X-Twigpage-Delivery` to
  recognise repetitions. Deliveries may arrive out of order; `occurredAt` tells the order.
- A failed delivery is repeated after 30 seconds, 2 and 10 minutes, then after 30 minutes and 1, 2, 4, 8 and 8 hours:
  about a day in total.
- If the server is stopped in the middle of an attempt, that attempt counts as failed and the next one follows within
  the hour.
- If the last attempt fails and the webhook had no success since that delivery started, the webhook is **disabled**
  and its owner gets an email (if email is configured). Fix the receiver, enable the webhook again, and send failed
  deliveries again with `POST /api/v1/webhook-deliveries/<id>/retry`.
- `GET /api/v1/webhooks/<id>/deliveries` lists deliveries with their status, attempts and the last error.
- Deliveries and stored events are removed after 30 days.

## Addresses

Addresses must use `https`. The server resolves the host name itself, refuses addresses in private, loopback,
link-local (including cloud metadata services) and other reserved networks, and connects to exactly the address it
checked. An administrator can allow such hosts with `OUTBOUND_ALLOW` (host names, addresses or ranges like
`10.20.0.0/16`); plain `http` is accepted only for hosts listed there. See [configuration](configuration.md).
