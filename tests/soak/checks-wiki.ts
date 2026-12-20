import { createHash } from 'node:crypto'
import type {
  CommentThread,
  Notification,
  NotificationList,
  PageContent,
  SearchResult,
  TreeNode,
  WebhookEvent,
  Page as WikiPage,
} from '@twigpage/schema/api'
import type { FinalPage } from './checks-content.ts'
import { command } from './commands.ts'
import { config } from './config.ts'
import { INTRUDER } from './persons.ts'
import type { Receiver } from './receiver.ts'
import type { Results } from './results.ts'
import type { Run } from './rules.ts'
import { countOf, until } from './util.ts'
import { optionId, property, SECRET_TITLE } from './world.ts'

/** Checks around the content: tree, comments, properties, files, webhooks, notifications, and what readers could do. */

const list = (values: unknown[]) => values.map((value) => JSON.stringify(value)).join(' or ')

export async function checkTree(run: Run, results: Results): Promise<void> {
  const { world, records } = run
  const api = world.people.admin.api
  const problems: string[] = []
  const nodes = new Map<string, TreeNode>()
  const walk = async (parentId: string | null): Promise<void> => {
    const children = await api.ok<TreeNode[]>(
      'GET',
      `/spaces/${world.spaceId}/tree${parentId ? `?parentId=${parentId}` : ''}`,
    )
    for (const node of children) {
      if (nodes.has(node.id)) {
        problems.push(`${node.title} (${node.id}) is in the tree twice`)
        continue
      }
      if (node.parentId !== parentId) problems.push(`${node.id} is listed below ${parentId}, but says ${node.parentId}`)
      nodes.set(node.id, node)
      if (node.hasChildren && node.kind === 'page') await walk(node.id)
    }
  }
  await walk(null)

  /** True, false, or null when an answer was lost and both are possible. A page is gone with the page above it. */
  const gone = (id: string): boolean | null => {
    const page = records.pages.get(id)
    if (!page) return false
    const own = page.deleted.possible()
    const self = own.every(Boolean) ? true : own.some(Boolean) ? null : false
    if (self !== false || !page.temporary) return self
    return gone(page.parents.list[0]!.value)
  }
  for (const page of records.pages.values()) {
    const node = nodes.get(page.id)
    const deleted = gone(page.id)
    if (deleted === true && node) problems.push(`${page.id} of ${page.by} was deleted, but is in the tree`)
    if (deleted === false && !node)
      problems.push(`${page.id} of ${page.by} is not in the tree (${list(page.titles.possible())})`)
    if (!node) continue
    if (!page.parents.possible().includes(node.parentId!))
      problems.push(`${page.id} is below ${node.parentId}, moved last to ${list(page.parents.possible())}`)
    if (!page.titles.possible().includes(node.title))
      problems.push(`${page.id} is called "${node.title}", named last ${list(page.titles.possible())}`)
    const facts = await api.ok<WikiPage>('GET', `/pages/${page.id}`)
    if (facts.createdBy.user?.id !== page.byUserId)
      problems.push(`${page.id} was created by ${page.by}, not by ${facts.createdBy.user?.name}`)
    if (!page.contentMark) continue
    const { markdown } = await api.ok<PageContent>('GET', `/pages/${page.id}/content`)
    const count = countOf(markdown ?? '', page.contentMark)
    if (count !== 1) problems.push(`text of ${page.id} (${page.by}) is there ${count} times`)
  }
  const known = new Set([
    ...records.pages.keys(),
    ...Object.values(world.pages),
    world.treeRoot,
    ...world.folders,
    world.database.id,
  ])
  for (const node of nodes.values())
    if (!known.has(node.id)) problems.push(`"${node.title}" (${node.id}) was created by nobody`)

  if (config.commands.sql) {
    const orphans = await command(
      config.commands.sql,
      `with recursive reached as (
         select id from pages where parent_id is null
         union select p.id from pages p join reached r on p.parent_id = r.id)
       select p.id from pages p left join pages above on above.id = p.parent_id
       where p.id not in (select id from reached) or (p.deleted_at is null and above.deleted_at is not null);`,
    )
    problems.push(
      ...orphans
        .split('\n')
        .filter(Boolean)
        .map((id) => `${id} hangs in a loop or below a deleted page`),
    )
  }
  results.add('the tree is whole', `${nodes.size} pages in the tree, ${records.pages.size} created and moved`, problems)
}

export async function checkProperties(run: Run, results: Results): Promise<void> {
  const { world, records } = run
  const problems: string[] = []
  const rows = new Map<string, WikiPage>()
  for (const id of [world.rows.contested, ...world.rows.own.values()])
    rows.set(id, await world.people.admin.api.ok<WikiPage>('GET', `/pages/${id}`))
  for (const [key, writes] of records.properties) {
    const [rowId, name, option] = key.split('/') as [string, string, string?]
    const row = rows.get(rowId)!
    const prop = property(world, name)
    let value: unknown = (row.properties as Record<string, unknown>)[prop.id] ?? null
    if (option) value = ((value as string[] | null) ?? []).includes(optionId(prop, option))
    // A box nobody ticks and a box somebody unticked look the same to everybody.
    if (prop.type === 'checkbox') value ??= false
    const possible = writes.possible().map((entry) => (name === 'Priority' ? optionId(prop, String(entry)) : entry))
    if (!possible.includes(value))
      problems.push(
        `${row.title} ${name}${option ? ` ${option}` : ''} is ${JSON.stringify(value)}, set last to ${list(possible)}`,
      )
  }
  const count = [...records.properties.values()].reduce((sum, writes) => sum + writes.list.length, 0)
  results.add(
    'properties have the last value that was set',
    `${count} changes of ${records.properties.size} values`,
    problems,
  )
}

/** Deleted for good means: not for administrators either, not in the trash, not in the search, not in the database. */
export async function checkPurged(run: Run, results: Results): Promise<void> {
  if (!run.purged) return
  const { pageIds, marks } = run.purged
  const { api } = run.world.people.admin
  const problems: string[] = []
  for (const id of pageIds)
    for (const path of [`/pages/${id}`, `/pages/${id}/content`, `/pages/${id}/versions`]) {
      const { status } = await api.send('GET', path)
      if (status !== 404) problems.push(`GET ${path} answers ${status}`)
    }
  const trash = JSON.stringify(await api.ok('GET', `/trash?spaceId=${run.world.spaceId}&limit=100`))
  for (const id of pageIds) if (trash.includes(id)) problems.push(`${id} is still in the trash`)
  for (const mark of marks) {
    const found = await api.ok<SearchResult>('GET', `/search?q=${mark.text}`)
    if (JSON.stringify(found).includes(pageIds[0]!) || JSON.stringify(found).includes(pageIds[1]!))
      problems.push(`${mark.text} is still found by the search`)
  }
  if (config.commands.sql) {
    const ids = pageIds.map((id) => `'${id}'`).join(', ')
    const left = await command(
      config.commands.sql,
      ['page_docs', 'page_versions', 'page_pending_authors', 'comment_threads', 'page_visits']
        .map((name) => `select '${name}' from ${name} where page_id in (${ids});`)
        .concat(`select 'pages' from pages where id in (${ids});`)
        .join('\n'),
    )
    problems.push(...[...new Set(left.split('\n').filter(Boolean))].map((name) => `rows are left in ${name}`))
  }
  results.add('deleted for good is gone', `${pageIds.length} pages, deleted by an administrator`, problems)
}

export async function checkComments(run: Run, results: Results): Promise<void> {
  const { world, records, ledger } = run
  const problems: string[] = []
  const threads: CommentThread[] = []
  for (const pageId of Object.values(world.pages))
    threads.push(...(await world.people.admin.api.ok<CommentThread[]>('GET', `/pages/${pageId}/threads`)))
  const comments = threads.flatMap((thread) => thread.comments)
  for (const record of records.comments) {
    const found = comments.filter((comment) => comment.body?.includes(record.mark))
    if (found.length !== 1) problems.push(`comment ${record.mark} is there ${found.length} times`)
    else if (found[0]!.threadId !== record.threadId) problems.push(`comment ${record.mark} is in another thread`)
    else if (found[0]!.author.user?.id !== record.byUserId || found[0]!.author.agent !== record.agent)
      problems.push(`comment ${record.mark} has another author`)
  }
  for (const mark of ledger.marks.values()) {
    if (!mark.pageId.startsWith('comment:') || mark.state === 'confirmed') continue
    const count = comments.filter((comment) => comment.body?.includes(mark.text)).length
    if (count > (mark.state === 'refused' ? 0 : 1))
      problems.push(`comment ${mark.text} (${mark.state}) is there ${count} times`)
  }
  for (const [threadId, writes] of records.resolved) {
    const thread = threads.find((entry) => entry.id === threadId)
    if (thread && !writes.possible().includes(thread.resolvedAt !== null))
      problems.push(
        `thread ${threadId} is ${thread.resolvedAt ? 'resolved' : 'open'}, set last to ${list(writes.possible())}`,
      )
  }
  results.add('comments are complete', `${records.comments.length} comments in ${threads.length} threads`, problems)
}

export async function checkFiles(run: Run, results: Results): Promise<void> {
  const problems: string[] = []
  for (const file of run.records.files) {
    const { status, bytes } = await run.world.people.admin.api.bytes(
      `/files/${file.id}/${encodeURIComponent(file.name)}`,
    )
    if (status !== 200) problems.push(`${file.name} of ${file.by}: status ${status}`)
    else if (createHash('sha256').update(bytes).digest('hex') !== file.sha256)
      problems.push(`${file.name} of ${file.by} has other bytes`)
  }
  results.add('uploaded files are whole', `${run.records.files.length} files read back`, problems)
}

/** Waits for the deliveries that were refused at first: the server repeats them after half a minute. */
export async function checkWebhooks(run: Run, results: Results, receiver: Receiver): Promise<void> {
  const { records, world } = run
  receiver.refuseSome = false
  const accepted = () => [...receiver.deliveries.values()].filter((delivery) => delivery.acceptedAt !== null)
  const problems = () => {
    const found: string[] = []
    const all = accepted()
    const count = (event: WebhookEvent, pageId: string) =>
      all.filter((entry) => entry.event === event && entry.page?.id === pageId).length
    for (const page of records.pages.values()) {
      const created = count('page.created', page.id)
      if (created !== 1) found.push(`page.created of ${page.id} (${page.by}): ${created} events`)
      const moves = page.parents.list.filter((write) => write.state === 'acked').slice(1)
      if (moves.some((write) => write.value !== page.parents.list[0]!.value) && count('page.moved', page.id) === 0)
        found.push(`page.moved of ${page.id}: no event`)
      if (
        page.deleted.list.some((write) => write.state === 'acked' && write.value) &&
        count('page.deleted', page.id) === 0
      )
        found.push(`page.deleted of ${page.id}: no event`)
      if (
        page.deleted.list.some((write) => write.state === 'acked' && !write.value) &&
        count('page.restored', page.id) === 0
      )
        found.push(`page.restored of ${page.id}: no event`)
    }
    for (const pageId of Object.values(world.pages))
      if (count('page.content_changed', pageId) === 0) found.push(`page.content_changed of ${pageId}: no event`)
    const changed = [...records.properties].filter(([, writes]) => writes.list.some((write) => write.state === 'acked'))
    for (const key of new Set(changed.map(([entry]) => entry.split('/')[0]!)))
      if (count('properties.changed', key) === 0) found.push(`properties.changed of ${key}: no event`)
    const perThread = new Map<string, number>()
    for (const comment of records.comments) perThread.set(comment.threadId, (perThread.get(comment.threadId) ?? 0) + 1)
    for (const [threadId, written] of perThread) {
      const sent = all.filter(
        (entry) => entry.event === 'comment.created' && entry.changes.threadId === threadId,
      ).length
      if (sent < written) found.push(`comment.created in thread ${threadId}: ${sent} events for ${written} comments`)
    }
    // A page that was deleted for good right after its creation may have been announced in between.
    const known = new Set([...records.pages.keys(), ...(run.purged?.pageIds ?? [])])
    const created = all.filter((entry) => entry.event === 'page.created' && !known.has(entry.page?.id ?? ''))
    found.push(...created.map((entry) => `page.created of an unknown page ${entry.page?.id}`))
    found.push(...receiver.problems)
    const pending = receiver.deliveries.size - all.length
    if (pending > 0) found.push(`${pending} refused deliveries were not sent again`)
    return found
  }
  await until(() => problems().length === 0, 120_000, 'the webhooks', 3000).catch(() => {})
  const again = [...receiver.deliveries.values()].filter((delivery) => delivery.attempts > 1).length
  results.add(
    'webhooks were sent for what happened',
    `${receiver.deliveries.size} deliveries, ${again} of them more than once`,
    problems(),
  )
}

async function notificationsOf(run: Run, who: keyof Run['world']['people']): Promise<Notification[]> {
  const items: Notification[] = []
  let cursor = ''
  do {
    const part = await run.world.people[who].api.ok<NotificationList>(
      'GET',
      `/notifications?limit=100${cursor && `&cursor=${encodeURIComponent(cursor)}`}`,
    )
    items.push(...part.items)
    cursor = part.nextCursor ?? ''
  } while (cursor)
  return items
}

export async function checkNotifications(run: Run, results: Results): Promise<void> {
  const { world, records } = run
  const watched = {
    reader: await notificationsOf(run, 'reader'),
    tabs: [] as Notification[],
    writer: [] as Notification[],
  }
  const problems = async () => {
    const found: string[] = []
    for (const who of Object.keys(watched) as (keyof typeof watched)[]) watched[who] = await notificationsOf(run, who)
    for (const entry of records.assignments) {
      const count = watched.reader.filter((item) => item.kind === 'assigned' && item.page?.id === entry.rowId).length
      if (count !== 1) found.push(`${count} notifications for an assignment in ${entry.rowId}`)
    }
    if (!watched.reader.some((item) => item.kind === 'page_changed' && item.page?.id === world.pages.main))
      found.push('the reader watches the main page, but heard nothing of its changes')
    for (const comment of records.comments)
      for (const personId of comment.mentions) {
        const who = personId === world.people.tabs.id ? 'tabs' : 'writer'
        const mayRead = who === 'writer' || comment.pageId !== world.pages.guarded
        const count = watched[who].filter(
          (item) => item.kind === 'mention' && item.threadId === comment.threadId,
        ).length
        if (count !== (mayRead ? 1 : 0))
          found.push(`${count} notifications for ${who} about the mention in ${comment.mark}`)
      }
    return found
  }
  await until(async () => (await problems()).length === 0, 90_000, 'the notifications', 5000).catch(() => {})
  const found = await problems()
  let mails = 0
  if (config.mailUrl) {
    const { messages } = (await (await fetch(`${config.mailUrl}/api/v1/messages?limit=1000`)).json()) as {
      messages: { To: { Address: string }[]; Subject: string; Snippet: string }[]
    }
    mails = messages.length
    const toReader = messages.filter((mail) => mail.To.some((to) => to.Address === world.people.reader.email))
    if (records.assignments.length > 0 && toReader.length === 0)
      found.push('the reader got no mail about her assignments')
    if (toReader.some((mail) => `${mail.Subject} ${mail.Snippet}`.includes(SECRET_TITLE)))
      found.push('a mail to the reader names the hidden page')
  }
  const total = Object.values(watched).reduce((sum, items) => sum + items.length, 0)
  results.add('notifications were sent for what happened', `${total} notifications, ${mails} mails`, found)
}

export async function checkReader(run: Run, results: Results, pages: FinalPage[]): Promise<void> {
  const { records, world } = run
  const problems = pages.filter((page) => page.text.includes(INTRUDER)).map((page) => `"${INTRUDER}" on ${page.name}`)
  const found = await world.people.admin.api.ok<SearchResult>('GET', `/search?q=${INTRUDER}`)
  problems.push(
    ...found.hits
      .filter((hit) => `${hit.page.title} ${hit.snippet}`.includes(INTRUDER))
      .map((hit) => `"${INTRUDER}" in ${hit.page.title}`),
  )
  const reader = world.people.reader.tokenApi
  const secret = await reader.ok<SearchResult>('GET', `/search?q=${SECRET_TITLE}`)
  if (secret.hits.some((hit) => hit.page.id === world.pages.guarded)) problems.push('the reader finds the hidden page')
  results.add('people without the right changed nothing', `${records.refusals.length} attempts refused`, problems)
}
