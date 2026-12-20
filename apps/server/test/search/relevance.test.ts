import type { SearchResult, TitleHit } from '@twigpage/schema/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestUser } from '../harness.ts'
import { type TreeTest, treeTest } from '../pages/helpers.ts'

/** What a search finds, with words as people and agents use them, and in which order. */

const PAGES: [title: string, markdown: string][] = [
  ['Hosting', 'The cost of hosting is paid from the budget of the team.'],
  ['Constants', 'A const is read from the configuration and never changes.'],
  ['Rechnungen', 'Die Rechnung vom März wird im Rechnungswesen geprüft und danach bezahlt.'],
  ['Reisekosten', 'Die Reisekostenabrechnung geht an die Buchhaltung.'],
  ['Kühlhaus', 'Die Überwachung der Kühlhäuser meldet jede Störung.'],
  ['Notifications', 'To switch the mails on, open the settings and choose which mails you want.'],
  ['Settings', 'The settings of the app are stored for each person.'],
  ['Machines', '| Name | Place |\n| --- | --- |\n| A5-022 | Hall 1 |\n| A5-0221 | Hall 2 |'],
  ['Spare parts', 'Order the belt for A5-022/A5-024 and the label A5-022_b.'],
  ['Scans', 'See INV-2031-004.pdf and INV-2031-0045.pdf.'],
  ['Invoice list', 'INV-2031-004 was paid, INV-2031-0045 is open.'],
  ['Releases', 'Version 2.4.1 repairs the import. v2.4.2-rc1 is a test, 12.4.1 belongs to another product.'],
  ['Server', 'Set `max_open_files=4096` in etc/worker_limits.conf and restart __main_loop__.'],
  ['Network', 'The database listens on 10.0.0.12:5432, the gateway is 10.0.0.1.'],
  [
    'Help',
    [
      ...Array.from({ length: 40 }, (_, i) =>
        i % 2 ? 'Your account shows the plan you chose.' : 'Delete old drafts to keep the list short.',
      ),
      '## How do I delete my account?',
      'Open your profile and choose Remove.',
    ].join('\n\n'),
  ],
]

describe('what a search finds', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
    for (const [title, markdown] of PAGES) await t.page(title, null, { markdown })
    await t.app.settle()
  }, 60_000)
  afterAll(() => t.close())

  const search = (q: string, as: TestUser = t.owner) => as.ok<SearchResult>('GET', `/search?q=${encodeURIComponent(q)}`)
  const titles = async (q: string) => (await search(q)).hits.map((hit) => hit.page.title)
  const quick = async (q: string) =>
    (await t.owner.ok<TitleHit[]>('GET', `/search/titles?q=${encodeURIComponent(q)}`)).map((hit) => hit.title)

  it('takes short words as they are written', async () => {
    expect(await titles('frost')).toEqual([])
    expect(await titles('cost')).toEqual(['Hosting'])
    expect(await titles('from')).toEqual(expect.arrayContaining(['Hosting', 'Constants']))
    expect(await titles('fron')).toEqual([])
    // Not `rapid` or `capital` for `api`, but words that begin with it.
    expect(await titles('tab')).toEqual([])
    expect(await titles('con')).toContain('Constants')
    expect(await quick('hoist')).toEqual([])
  })

  it('shows the passage with all words of a question, wherever it is in a long text', async () => {
    const [hit] = (await search('How do I delete my account?')).hits
    expect(hit!.page.title).toBe('Help')
    expect(hit!.snippet).toContain('How do I <<delete>> my <<account>>?')
  })

  it('finds longer words with a typing error, in English and German', async () => {
    for (const [typed, title] of [
      ['Rechnug', 'Rechnungen'],
      ['Rehcnung', 'Rechnungen'],
      ['bugdet', 'Hosting'],
      ['configuraton', 'Constants'],
      ['notificatoins', 'Notifications'],
      ['Störnug', 'Kühlhaus'],
      ['Uberwachung', 'Kühlhaus'],
      ['Kuehlhaus', 'Kühlhaus'],
      ['Reisekostenabrechnnug', 'Reisekosten'],
    ] as const) {
      const { hits } = await search(typed)
      expect(hits[0]?.page.title, typed).toBe(title)
    }
    expect((await search('Rechnug')).hits[0]!.match).toBe('similar')
    expect(await quick('Rechnugen')).toEqual(['Rechnungen'])
  })

  it('finds other forms of a word and words inside compound words, the word itself first', async () => {
    expect(await titles('Rechnung')).toEqual(['Rechnungen', 'Reisekosten'])
    expect(await titles('Rechnungen')).toEqual(['Rechnungen', 'Reisekosten'])
    expect(await titles('abrechnung')).toEqual(['Reisekosten'])
    expect(await titles('Kühlhaus')).toEqual(['Kühlhaus'])
  })

  it('finds codes, versions and names with underscores exactly as typed, with and without quotes', async () => {
    const all = async (q: string) => (await titles(q)).sort()
    for (const q of ['A5-022', 'a5-022', '"A5-022"', '(A5-022)'])
      expect((await titles(q)).slice(0, 2).sort(), q).toEqual(['Machines', 'Spare parts'])
    for (const q of ['INV-2031-004', '"INV-2031-004"', '2031-004'])
      expect(await all(q), q).toEqual(['Invoice list', 'Scans'])
    expect(await titles('INV-2031-0045')).toEqual(expect.arrayContaining(['Invoice list', 'Scans']))
    for (const q of ['2.4.1', '"2.4.1"', '2.4.2', 'v2.4.2', 'v2.4.1', '"v2.4.2-rc1"'])
      expect(await titles(q), q).toEqual(['Releases'])
    for (const q of ['max_open_files', 'open_files', 'worker_limits', '"worker_limits.conf"', '__main_loop__'])
      expect(await titles(q), q).toEqual(['Server'])
    expect(await titles('10.0.0.1')).toEqual(['Network'])
    // Another number is another thing.
    expect(await titles('"2.4"')).not.toContain('Network')
    expect(await titles('INV-2031-009')).toEqual([])
    expect(await titles('"A5-02"')).toEqual([])
    // While it is being typed.
    expect(await all('A5-02')).toEqual(['Machines', 'Spare parts'])
    const [hit] = (await search('max_open_files')).hits
    expect(hit!.snippet).toContain('<<max_open_files>>')
  })

  it('finds a phrase in quotes only word for word', async () => {
    expect(await titles('"open the settings"')).toEqual(['Notifications'])
    expect(await titles('„mails on, open“')).toEqual(['Notifications'])
    expect(await titles('"mails on open"')).toEqual(['Notifications'])
    expect(await titles('"the open settings"')).toEqual([])
    expect(await titles('"opens the setting"')).toEqual([])
    expect(await titles('"the settings" person')).toEqual(['Settings'])
    expect(await titles('"cos"')).toEqual([])
  })

  it('answers questions: small words are not needed, and most of the words are enough', async () => {
    expect(await titles('how do I switch the mails on')).toEqual(['Notifications'])
    expect((await titles('Wie wird die Rechnung bezahlt?'))[0]).toBe('Rechnungen')
    const result = await search('hosting budget zebra')
    expect(result.hits.map((hit) => [hit.page.title, hit.match])).toEqual([['Hosting', 'partial']])
    // Complete hits come first. One of two words is not most of them.
    const both = await search('switch mails settings')
    expect(both.hits.map((hit) => hit.match)).toEqual(['complete'])
    // If no page has all or most words, the pages with some of them follow, marked as such.
    const some = await search('zebra hosting')
    expect(some.hits.map((hit) => [hit.page.title, hit.match, hit.missing])).toEqual([
      ['Hosting', 'partial', ['zebra']],
    ])
    // A search for nothing but small words still finds them.
    expect(await titles('of the')).toEqual(expect.arrayContaining(['Hosting', 'Settings']))
  })

  it('ranks pages higher that also have the small words', async () => {
    const space = await t.app.space({ [t.owner.id]: 'full' }, 'Support')
    await t.page('Both', null, { spaceId: space, markdown: 'Our IT support helps. Ask the man of support.' })
    for (const i of [1, 2, 3])
      await t.page(`Only ${i}`, null, { spaceId: space, markdown: 'Support of the canteen. Support, support!' })
    await t.app.settle()
    expect((await titles('IT support'))[0]).toBe('Both')
    expect((await titles('man support'))[0]).toBe('Both')
  })

  it('keeps the last words of a long question, and codes before all others', async () => {
    const space = await t.app.space({ [t.owner.id]: 'full' }, 'Machine hall')
    const markdown = 'If the machine B7-133 stops, the team calls for help. Find the number below.'
    await t.page('Answer', null, { spaceId: space, markdown })
    for (const i of [1, 2, 3])
      await t.page(`Other ${i}`, null, { spaceId: space, markdown: 'The team can find every machine in building 1.' })
    await t.app.settle()
    const question = 'How do I find out what the team has to do when the machine B7-133 stops'
    expect((await titles(question))[0]).toBe('Answer')
    const many = 'alpha bravo charlie delta echo foxtrot golf hotel india juliett kilo lima mike B7-133'
    // No page has most of these words: the one with the code is still found.
    expect(await titles(many)).toEqual(['Answer'])
    expect((await titles(`${question} ${many}`))[0]).toBe('Answer')
  })

  it('shows the word itself before titles that have the letters inside another word', async () => {
    await t.page('Gallery', null, { markdown: 'A modern art show.' })
    await t.page('Party', null, { markdown: 'Nothing.' })
    await t.page('Art deco', null, { markdown: 'Nothing.' })
    await t.app.settle()
    const { hits } = await search('art')
    expect(hits.map((hit) => [hit.page.title, hit.match])).toEqual([
      ['Art deco', 'complete'],
      ['Gallery', 'complete'],
      ['Party', 'similar'],
      ['Spare parts', 'similar'],
    ])
  })

  it('finds phone numbers', async () => {
    await t.page('Phone', null, { markdown: 'Call +49 170 1234567 or +44-20-555.' })
    await t.app.settle()
    for (const q of ['+49 170 1234567', '+49', '"+49 170"', '+44-20-555', '170 1234567']) {
      const { hits } = await search(q)
      expect(
        hits.map((hit) => [hit.page.title, hit.match]),
        q,
      ).toEqual([['Phone', 'complete']])
    }
  })

  it('finds pages with some words in the title and the others in the text', async () => {
    expect(await titles('Machines Hall')).toEqual(['Machines'])
    expect((await search('Releases import')).hits[0]!.match).toBe('complete')
  })

  it('knows the words of a new title at once', async () => {
    const page = await t.page('Walrus')
    await t.owner.ok('PATCH', `/pages/${page.id}`, { title: 'Orangutan' })
    await t.app.ctx.bus.idle()
    expect(await titles('Orangutna')).toEqual(['Orangutan'])
  })

  it('does not tell by the number or kind of hits what hidden pages contain', async () => {
    const reader = await t.app.user('Reader')
    const open = await t.app.space({ [t.owner.id]: 'full', [reader.id]: 'view' }, 'Open')
    const closed = await t.app.space({ [t.owner.id]: 'full' }, 'Closed')
    await t.page('Minerals', null, { spaceId: open, markdown: 'Quartzite and slate are found near the river.' })
    await t.page('Rivers', null, { spaceId: open, markdown: 'A long river.' })
    await t.app.settle()
    const queries = ['quartzite', 'quartzitte', 'slate river granite', 'granite', 'Minerals', '"slate are"', 'GR-100']
    const ask = async () => {
      const answers = []
      for (const q of queries) {
        answers.push(await search(q, reader))
        answers.push(await reader.ok('GET', `/search/titles?q=${encodeURIComponent(q)}`))
      }
      return answers
    }
    const before = await ask()
    for (let i = 0; i < 5; i++)
      await t.page(`Minerals quartzitte granite ${i}`, null, {
        spaceId: closed,
        markdown: 'Quartzitte, quartzite, granite GR-100 and slate are in the river.',
      })
    await t.app.settle()
    expect(await ask()).toEqual(before)
    expect((await search('granite')).total).toBe(5)
  })
})

/** Pages of a space in German, where the index has stems: `reisekostenabrechn`, `wasserpump`. */
describe('what a search finds in a space in German', () => {
  let t: TreeTest
  beforeAll(async () => {
    t = await treeTest({ real: true })
    const german = await t.app.space({ [t.owner.id]: 'full' }, 'German')
    await t.owner.ok('PATCH', `/spaces/${german}`, { language: 'german' })
    for (const [title, markdown] of [
      ['Reisen', 'Die Reisekostenabrechnung geht an die Buchhaltung.'],
      ['Technik', 'Die Wasserpumpe steht neben der Stehlampe in der Sporthalle.'],
      ['Alltag', 'Die Schulküche, die Barkasse, die Checkliste und die Landkarte.'],
      ['Wohnen', 'Die Kaltmiete für das Kühlhaus.'],
      ['Hamlet', 'Es heißt: Sein oder nicht sein.'],
      ['Anderes', 'Nicht jeder kann oder will es sein. Pumpwerk, Kartoffel und Listenpreis.'],
      ['Hilfe', 'Unser IT Support hilft.'],
      ['Kantine', 'Der Support der Kantine hilft. Support, Support!'],
      ['Werkstatt', 'Der Support der Werkstatt hilft, Support ist alles.'],
    ] as const)
      await t.page(title, null, { spaceId: german, markdown })
    await t.app.settle()
  }, 60_000)
  afterAll(() => t.close())

  const titles = async (q: string) =>
    (await t.owner.ok<SearchResult>('GET', `/search?q=${encodeURIComponent(q)}`)).hits.map((hit) => hit.page.title)

  it.each([
    ['Rechnung', 'Reisen'],
    ['Abrechnung', 'Reisen'],
    ['Kostenabrechnung', 'Reisen'],
    ['Rechnungen', 'Reisen'],
    ['Lampe', 'Technik'],
    ['Halle', 'Technik'],
    ['Hallen', 'Technik'],
    ['Kasse', 'Alltag'],
    ['Küche', 'Alltag'],
    ['Küchen', 'Alltag'],
    ['Karten', 'Alltag'],
    ['Miete', 'Wohnen'],
    ['Häuser', 'Wohnen'],
  ])('finds the compound word for %s', async (typed, title) => {
    expect(await titles(typed)).toEqual([title])
  })

  it.each([
    ['Pumpe', 'Technik'],
    ['Pumpen', 'Technik'],
    ['Liste', 'Alltag'],
    ['Karte', 'Alltag'],
  ])('finds %s inside a word too, not only at its beginning', async (typed, title) => {
    expect(await titles(typed)).toContain(title)
  })

  it('finds a compound word with typing errors, and marks it', async () => {
    const { hits } = await t.owner.ok<SearchResult>('GET', '/search?q=Rechnung')
    expect(hits[0]!.snippet).toContain('<<Reisekostenabrechnung>>')
    expect(await titles('Wasserpunpe')).toEqual(['Technik'])
  })

  it('finds a phrase of nothing but small words', async () => {
    expect(await titles('"sein oder nicht sein"')).toEqual(['Hamlet'])
    expect(await titles('"nicht sein" heißt')).toEqual(['Hamlet'])
    expect(await titles('"oder nicht oder"')).toEqual([])
  })

  it('ranks pages with the small words first', async () => {
    expect((await titles('IT Support'))[0]).toBe('Hilfe')
  })
})
