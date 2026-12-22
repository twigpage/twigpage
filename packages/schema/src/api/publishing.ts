import { z } from 'zod'
import { Id, Timestamp } from './common.ts'
import { RelatedPage } from './properties.ts'

export const PublishTarget = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('sftp'),
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65535).default(22),
    username: z.string().min(1).max(200),
    /** Absolute or relative folder on the server. */
    path: z.string().min(1).max(1000),
    /** `SHA256:…` as shown by `ssh-keygen -lf`. The upload is refused if the server shows another key. */
    hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  }),
  /** Folder below the configured export directory of the server. */
  z.object({ kind: z.literal('folder'), path: z.string().regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/) }),
])
export type PublishTarget = z.infer<typeof PublishTarget>
export const OldPublishTarget = z.object({
  target: PublishTarget,
  /** When the site got another target. */
  since: Timestamp,
  /** Why the files could not be removed so far; null before the first attempt. */
  error: z.string().nullable(),
})
export type OldPublishTarget = z.infer<typeof OldPublishTarget>
export const PublishRun = z.object({
  id: Id,
  siteId: Id,
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
  pages: z.number().int(),
  uploaded: z.number().int(),
  deleted: z.number().int(),
  /** Pages or blocks left out, with the reason. */
  warnings: z.array(z.string()),
  error: z.string().nullable(),
})
export type PublishRun = z.infer<typeof PublishRun>
export const PublishSite = z.object({
  id: Id,
  root: RelatedPage,
  name: z.string(),
  /** Public address without trailing slash, used for links and shown on the page. */
  baseUrl: z.url(),
  language: z.string(),
  logoFileId: Id.nullable(),
  faviconFileId: Id.nullable(),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .nullable(),
  footerMarkdown: z.string().nullable(),
  /**
   * File path of a page. Placeholders: `{title}` title with its case kept and dashes for other characters, `{slug}`
   * title in lower case, `{id}` page id without dashes, `{sourceId}` id in the system the page was imported from (falls
   * back to `{id}`), `{path}` slugs of all ancestors and the page.
   */
  filePattern: z.string().regex(/^[A-Za-z0-9/_.{}-]+\.html$/),
  /** Address of a page relative to `baseUrl`, same placeholders. Usually the file pattern without `.html`. */
  linkPattern: z.string().regex(/^[A-Za-z0-9/_.{}-]+$/),
  /** Adds `<meta name="robots" content="noindex">` and a robots.txt that blocks crawlers. */
  noIndex: z.boolean(),
  enabled: z.boolean(),
  target: PublishTarget,
  /** Public half of the SSH key the application created for this site. */
  sshPublicKey: z.string().nullable(),
  /** Earlier targets where files of the site still lie. They are removed by the next runs. */
  oldTargets: z.array(OldPublishTarget),
  /** The latest run, also one that waits or runs now; null before the first. */
  lastRun: PublishRun.nullable(),
})
export type PublishSite = z.infer<typeof PublishSite>
export const SavePublishSite = PublishSite.omit({
  id: true,
  root: true,
  sshPublicKey: true,
  oldTargets: true,
  lastRun: true,
}).extend({
  rootPageId: Id,
  // Upper bounds, and only web addresses as base: the base address ends up in every link of the site.
  name: z.string().max(200),
  baseUrl: z.url({ protocol: /^https?$/ }).max(2000),
  language: z.string().max(50),
  footerMarkdown: z.string().max(100_000).nullable(),
  filePattern: PublishSite.shape.filePattern.max(500),
  linkPattern: PublishSite.shape.linkPattern.max(500),
  /** Own private key in OpenSSH format. Without it the application creates one. */
  sshPrivateKey: z.string().max(20_000).optional(),
})
export const PagePublishing = z.object({
  sites: z.array(
    z.object({
      siteId: Id,
      siteName: z.string(),
      url: z.string().nullable(),
      reason: z.string().nullable(),
      lastRun: PublishRun.nullable(),
    }),
  ),
})
export type PagePublishing = z.infer<typeof PagePublishing>

/** Changes of a site: only what is given changes. A new `sshPrivateKey` replaces the key, everything else stays. */
export const UpdatePublishSite = SavePublishSite.partial().extend({
  /**
   * Values the change started from. If one of them is different by now, the request is refused with `conflict` and
   * nothing changes.
   */
  before: SavePublishSite.omit({ sshPrivateKey: true }).partial().optional(),
  /**
   * What happens to the files at the old place when the target changes. By default the next run removes them, once the
   * new target has the site. `false` leaves them there; without a new target it gives up on all `oldTargets`.
   */
  removeOldFiles: z.boolean().optional(),
})
export const RunPublishSite = z.object({
  /** Upload every file again, also those the target has already. */
  full: z.boolean().default(false),
})
export const DeletePublishSite = z.object({
  /** Also remove the uploaded files from the target and from earlier targets. Without it they stay there. */
  removeFiles: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
})
/** Checks a target with the site's key: connection, host key, sign-in and permission to write. Changes nothing. */
export const TestPublishTarget = z.object({ target: PublishTarget.optional() })
export const PublishTestResult = z.object({
  ok: z.boolean(),
  /** Host key the server showed, for SFTP. */
  hostKeyFingerprint: z.string().nullable(),
  error: z.string().nullable(),
})
export type PublishTestResult = z.infer<typeof PublishTestResult>
/** Reads the host key of an SFTP server, so that a person can compare it with the one the server's operator gives. */
export const ReadHostKey = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535).default(22),
})
export const HostKey = z.object({
  /** `SHA256:…` as shown by `ssh-keygen -lf`. */
  fingerprint: z.string(),
  /** For example `ssh-ed25519`. */
  keyType: z.string(),
})
export type HostKey = z.infer<typeof HostKey>
