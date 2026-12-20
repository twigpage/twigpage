import { z } from 'zod'
import { Id, Timestamp, UserRef } from './common.ts'

export const WEBHOOK_EVENTS = [
  'page.created',
  'page.updated',
  'page.moved',
  'page.deleted',
  'page.restored',
  'page.content_changed',
  'properties.changed',
  'comment.created',
  'comment.resolved',
  'publish.finished',
] as const
export const WebhookEvent = z.enum(WEBHOOK_EVENTS)
export type WebhookEvent = z.infer<typeof WebhookEvent>
export const Webhook = z.object({
  id: Id,
  name: z.string(),
  url: z.url(),
  events: z.array(WebhookEvent),
  /** Only pages at or below this page or in this space. Null: everything the owner may see. */
  scopeId: Id.nullable(),
  enabled: z.boolean(),
  createdAt: Timestamp,
  lastSuccessAt: Timestamp.nullable(),
  lastErrorAt: Timestamp.nullable(),
  lastError: z.string().nullable(),
  /** Who receives the events; their permissions decide what is sent. Administrators see webhooks of everybody. */
  owner: UserRef.nullable().optional(),
})
export type Webhook = z.infer<typeof Webhook>
export const SaveWebhook = z.object({
  name: z.string().trim().min(1).max(200),
  url: z.url({ protocol: /^https?$/ }).max(2000),
  events: z.array(WebhookEvent).min(1).max(100),
  scopeId: Id.nullable().default(null),
  enabled: z.boolean().default(true),
})
const WebhookFields = z.object({
  name: SaveWebhook.shape.name.optional(),
  url: SaveWebhook.shape.url.optional(),
  events: SaveWebhook.shape.events.optional(),
  scopeId: Id.nullable().optional(),
  enabled: z.boolean().optional(),
})
/** Only the fields that are given change. No defaults here: they would overwrite the stored values. */
export const UpdateWebhook = WebhookFields.extend({
  /**
   * Values the change started from. If one of them is different by now, the request is refused with `conflict` and
   * nothing changes.
   */
  before: WebhookFields.optional(),
})
/** Answer of `POST /webhooks/:id/test`. The test is sent at once and not stored as a delivery. */
export const WebhookTestResult = z.object({
  ok: z.boolean(),
  responseStatus: z.number().int().nullable(),
  error: z.string().nullable(),
  durationMs: z.number().int(),
})
export type WebhookTestResult = z.infer<typeof WebhookTestResult>
/** `secret` is shown once. Signature header: `x-twigpage-signature: t=<unix>,v1=<hmac-sha256 of "<t>.<body>">`. */
export const CreatedWebhook = Webhook.extend({ secret: z.string() })
export type CreatedWebhook = z.infer<typeof CreatedWebhook>
export const WebhookDelivery = z.object({
  id: Id,
  event: WebhookEvent,
  createdAt: Timestamp,
  attempts: z.number().int(),
  status: z.enum(['pending', 'delivered', 'failed']),
  responseStatus: z.number().int().nullable(),
  error: z.string().nullable(),
})
export type WebhookDelivery = z.infer<typeof WebhookDelivery>
