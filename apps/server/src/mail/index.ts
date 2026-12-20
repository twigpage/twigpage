import { type Locale, pageSegment, UserSettings } from '@twigpage/schema/api'
import { sql } from 'kysely'
import nodemailer from 'nodemailer'
import type { AppContext } from '../core/context.ts'
import type { Routes } from '../core/routes.ts'
import type { MailService } from '../core/services.ts'
import { usersWithAccess } from '../permissions/index.ts'
import { TEXTS } from './texts.ts'

export const MAIL_JOB = 'mail.notifications'
export const SWEEP_JOB = 'mail.sweep'
/** Older notifications are not worth an email any more. */
const MAX_AGE_HOURS = 24

export function createMailService(ctx: AppContext): MailService {
  const { SMTP_URL, MAIL_FROM } = ctx.config
  if (!SMTP_URL || !MAIL_FROM) {
    return {
      enabled: false,
      async send() {
        throw new Error('Email is not configured (SMTP_URL and MAIL_FROM).')
      },
    }
  }
  // Shorter than the time a shutdown gives running jobs: an email that was not handed over in time goes back to the
  // waiting ones instead of being lost. Once connected, a slow server gets the usual time, as it may have taken the
  // message already. Options in SMTP_URL win.
  const transport = nodemailer.createTransport({ url: SMTP_URL, connectionTimeout: 10_000, greetingTimeout: 10_000 })
  return {
    enabled: true,
    async send(message) {
      await transport.sendMail({ from: MAIL_FROM, ...message })
    },
  }
}

const DEFAULT_KINDS = UserSettings.parse({}).email

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c)
/** Header values must stay on one line. */
const oneLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()

/**
 * Whether the mail server refused this address or this message for good. Sending again every few minutes would change
 * nothing and harm the sender's reputation. Refusals by its policy (5.7.x: relaying, sign-in) concern the
 * configuration, which somebody can put right.
 */
function refusedForGood(error: unknown): boolean {
  const { permanent, command, response } = error as { permanent?: boolean; command?: string; response?: string }
  return permanent === true && (command === 'RCPT TO' || command === 'DATA') && !/\b5\.7\.\d/.test(response ?? '')
}

interface Pending {
  id: string
  kind: keyof (typeof TEXTS)['en']['line']
  page_id: string | null
  actor_id: string | null
  excerpt: string
  title: string | null
  access_root: string | null
  database_root: string | null
  page_deleted: boolean
}

/**
 * Takes the notifications of one person that are due, marks them as emailed and sends them in one message. On a
 * failure the marks are taken back and the job repeats; the mark before sending means that a crash in between costs
 * this one email rather than sending it twice.
 */
export async function sendDigest(ctx: AppContext, userId: string): Promise<void> {
  if (!ctx.mail.enabled) return
  const user = await ctx.db
    .selectFrom('users')
    .select(['email', 'settings', 'disabled_at'])
    .where('id', '=', userId)
    .executeTakeFirst()
  if (!user?.email || user.disabled_at) return
  const parsed = UserSettings.safeParse(user.settings ?? {})
  const settings = parsed.success ? parsed.data : UserSettings.parse({})
  if (settings.email.length === 0) return
  const delay = ctx.config.MAIL_DELAY_SECONDS

  const { claimed, later } = await ctx.db.transaction().execute(async (trx) => {
    const { rows } = await sql<Pending & { due: boolean; created_at: Date }>`
      select n.id, n.kind, n.page_id, n.actor_id, n.excerpt, n.created_at, p.title, p.access_root,
        d.access_root as database_root,
        (p.deleted_at is not null) as page_deleted, n.created_at <= now() - make_interval(secs => ${delay}) as due
      from notifications n left join pages p on p.id = n.page_id left join pages d on d.id = p.database_id
      where n.user_id = ${userId}::uuid and n.read_at is null and n.emailed_at is null
        and n.kind = any(${settings.email}::text[])
        and n.created_at > now() - make_interval(hours => ${MAX_AGE_HOURS})
      order by n.created_at for update of n skip locked`.execute(trx)
    const due: Pending[] = []
    let later: Date | null = null
    for (const row of rows) {
      if (!row.due) {
        later ??= row.created_at
        continue
      }
      if (row.page_id) {
        // Access may have gone since the notification was made.
        if (row.page_deleted || !row.access_root) continue
        if (!(await usersWithAccess(trx, row.access_root, [userId])).has(userId)) continue
        // An assignment names the property. That is for people who see the database, not only its row.
        if (row.kind === 'assigned' && row.database_root)
          if (!(await usersWithAccess(trx, row.database_root, [userId])).has(userId)) row.excerpt = ''
      }
      due.push(row)
    }
    if (due.length === 0) return { claimed: null, later }
    const at = new Date()
    await trx
      .updateTable('notifications')
      .set({ emailed_at: at })
      .where(
        'id',
        'in',
        due.map((row) => row.id),
      )
      .execute()
    return { claimed: { rows: due, at }, later }
  })
  if (claimed) await deliver(ctx, { id: userId, email: user.email }, claimed, settings.locale)
  if (later) {
    const wait = Math.max(1, Math.ceil((later.getTime() + delay * 1000 - Date.now()) / 1000) + 1)
    await ctx.jobs.enqueue(MAIL_JOB, { userId }, { key: `mail:${userId}`, delaySeconds: wait })
  }
}

async function deliver(
  ctx: AppContext,
  user: { id: string; email: string },
  claimed: { rows: Pending[]; at: Date },
  locale: Locale | null,
): Promise<void> {
  try {
    await ctx.mail.send({ to: user.email, ...(await compose(ctx, claimed.rows, locale)) })
  } catch (error) {
    if (refusedForGood(error)) {
      ctx.log.warn({ err: error, userId: user.id }, 'The mail server refused an email for good; it is not sent again')
      return
    }
    await ctx.db
      .updateTable('notifications')
      .set({ emailed_at: null })
      .where(
        'id',
        'in',
        claimed.rows.map((row) => row.id),
      )
      .where('emailed_at', '=', claimed.at)
      .execute()
    throw error
  }
}

/** Where a notification leads that belongs to no page. */
const PLACE_WITHOUT_PAGE: Partial<Record<Pending['kind'], string>> = {
  publish_failed: '/admin/publishing',
  publish_emptied: '/admin/publishing',
}

async function compose(ctx: AppContext, rows: Pending[], locale: Locale | null) {
  const texts = TEXTS[locale ?? ctx.config.DEFAULT_LOCALE]
  const actorIds = [...new Set(rows.flatMap((row) => (row.actor_id ? [row.actor_id] : [])))]
  const actors = actorIds.length
    ? await ctx.db.selectFrom('users').select(['id', 'name']).where('id', 'in', actorIds).execute()
    : []
  const names = new Map(actors.map((a) => [a.id, a.name]))
  const base = ctx.config.PUBLIC_URL
  const items = rows.map((row) => ({
    line: oneLine(
      texts.line[row.kind](
        (row.actor_id && names.get(row.actor_id)) || texts.someone,
        oneLine(row.title || texts.untitled),
      ),
    ),
    excerpt: oneLine(row.excerpt),
    link: row.page_id
      ? `${base}/p/${pageSegment(row.page_id, row.title)}`
      : `${base}${PLACE_WITHOUT_PAGE[row.kind] ?? ''}`,
  }))
  const settingsUrl = `${base}/settings/notifications`
  const subject = items.length === 1 ? texts.subjectOne(items[0]!.line) : texts.subjectMany(items.length)
  const text = [
    texts.intro,
    '',
    ...items.flatMap((item) => [
      `- ${item.line}`,
      ...(item.excerpt ? [`  ${item.excerpt}`] : []),
      `  ${item.link}`,
      '',
    ]),
    '--',
    texts.footer,
    settingsUrl,
    '',
  ].join('\n')
  const html = `<!doctype html><html><body style="font-family:sans-serif;line-height:1.5;color:#222">
<p>${escapeHtml(texts.intro)}</p>
<ul style="padding-left:1.2em">
${items
  .map(
    (item) =>
      `<li style="margin-bottom:0.8em"><strong>${escapeHtml(item.line)}</strong>${
        item.excerpt ? `<br><span style="color:#555">${escapeHtml(item.excerpt)}</span>` : ''
      }<br><a href="${escapeHtml(item.link)}">${escapeHtml(texts.open)}</a></li>`,
  )
  .join('\n')}
</ul>
<p style="font-size:0.85em;color:#777">${escapeHtml(texts.footer)} <a href="${escapeHtml(settingsUrl)}">${escapeHtml(
    texts.settings,
  )}</a></p>
</body></html>`
  return { subject: oneLine(subject), text, html }
}

/** Finds people with due notifications that no job covers, for example after a restart. */
export async function sweep(ctx: AppContext): Promise<void> {
  if (!ctx.mail.enabled) return
  const { rows } = await sql<{ user_id: string }>`
    select distinct n.user_id from notifications n join users u on u.id = n.user_id
    where n.read_at is null and n.emailed_at is null and u.email is not null and u.disabled_at is null
      and n.created_at <= now() - make_interval(secs => ${ctx.config.MAIL_DELAY_SECONDS})
      and n.created_at > now() - make_interval(hours => ${MAX_AGE_HOURS})
      and n.kind in (select jsonb_array_elements_text(coalesce(u.settings->'email', ${JSON.stringify(DEFAULT_KINDS)}::jsonb)))`.execute(
    ctx.db,
  )
  for (const row of rows) await ctx.jobs.enqueue(MAIL_JOB, { userId: row.user_id }, { key: `mail:${row.user_id}` })
}

export const routes: Routes = (_api, ctx) => {
  ctx.jobs.define<{ userId: string }>(MAIL_JOB, (data) => sendDigest(ctx, data.userId), {
    concurrency: 4,
    retryLimit: 6,
    retryDelaySeconds: 30,
    retryBackoff: true,
  })
  ctx.bus.on('notifications.changed', async (event) => {
    if (!ctx.mail.enabled) return
    // One waiting job per person collects everything that arrives until it runs.
    for (const userId of event.data.created ?? [])
      await ctx.jobs.enqueue(
        MAIL_JOB,
        { userId },
        { key: `mail:${userId}`, delaySeconds: ctx.config.MAIL_DELAY_SECONDS + 1 },
      )
  })
  ctx.jobs.define(SWEEP_JOB, () => sweep(ctx), { schedule: '*/5 * * * *', retryLimit: 1 })
}
