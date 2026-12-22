import { attr, escapeHtml } from '../render/html.ts'
import type { Texts } from './i18n.ts'
import type { PageNode } from './paths.ts'

/** Addresses and shared parts every page of a site uses. */
export interface SiteChrome {
  name: string
  language: string
  texts: Texts
  /** Root-relative address of the start page, e.g. `/docs/`. */
  home: string
  noIndex: boolean
  stylesheet: string
  /** Extra style sheet for pages with formulas. */
  mathStylesheet: string | null
  logo: { href: string; width: number | null; height: number | null } | null
  favicon: { href: string; type: string } | null
  search: { script: string; uiScript: string; uiStylesheet: string; bundle: string } | null
  footer: string
  /** Root-relative address of a page. */
  href(node: PageNode): string
  /** Full sidebar tree (small sites) or only the branch that leads to the page (large sites). */
  fullNavigation: boolean
  roots: readonly PageNode[]
}

export interface PageView {
  node: PageNode | null
  title: string
  icon: string | null
  /** Absolute address for `rel=canonical`; null for pages without a fixed address (404). */
  canonical: string | null
  description: string
  body: string
  toc: string
  math: boolean
  updatedAt: string | null
  previous: PageNode | null
  next: PageNode | null
  noIndex: boolean
  /** Markup of the cover above the title, or empty. */
  cover?: string
}

/** An empty icon: the browser asks for no `/favicon.ico`. The policy allows `data:` images. */
const NO_ICON = '<link rel="icon" href="data:,">'

const link = (href: string, rel: string, extra = ''): string => `<link rel="${rel}" href="${escapeHtml(href)}"${extra}>`

function head(chrome: SiteChrome, view: PageView): string {
  const title = view.node?.parent === null ? chrome.name : `${view.title} – ${chrome.name}`
  const parts = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    view.description ? `<meta name="description"${attr('content', view.description)}>` : '',
    '<meta name="color-scheme" content="light dark">',
    view.noIndex || chrome.noIndex ? '<meta name="robots" content="noindex">' : '',
    view.canonical ? link(view.canonical, 'canonical') : '',
    // Without an icon, browsers would ask for /favicon.ico on every first visit and get a 404.
    chrome.favicon ? link(chrome.favicon.href, 'icon', attr('type', chrome.favicon.type)) : NO_ICON,
    link(chrome.stylesheet, 'stylesheet'),
    view.math && chrome.mathStylesheet ? link(chrome.mathStylesheet, 'stylesheet') : '',
    chrome.search ? link(chrome.search.uiStylesheet, 'stylesheet') : '',
    chrome.search ? `<script src="${escapeHtml(chrome.search.uiScript)}" defer></script>` : '',
    chrome.search ? `<script src="${escapeHtml(chrome.search.script)}" defer></script>` : '',
  ]
  return parts.filter(Boolean).join('\n')
}

function header(chrome: SiteChrome, withMenu: boolean): string {
  // A checkbox opens the navigation on phones, so the menu works without script.
  const menu = withMenu
    ? `<input type="checkbox" class="tp-nav-toggle" id="tp-nav-toggle" aria-controls="tp-navigation"${attr('aria-label', chrome.texts.menu)}><label class="tp-nav-button" for="tp-nav-toggle" aria-hidden="true">${escapeHtml(chrome.texts.menu)}</label>`
    : ''
  const logo = chrome.logo
    ? `<img src="${escapeHtml(chrome.logo.href)}" alt=""${attr('width', chrome.logo.width)}${attr('height', chrome.logo.height)}>`
    : ''
  const search = chrome.search
    ? `<div class="tp-search" id="tp-search" role="search"${attr('aria-label', chrome.texts.search)}${attr('data-bundle', chrome.search.bundle)}${attr('data-label', chrome.texts.search)}></div>`
    : ''
  return `<header class="tp-header"><a class="tp-brand" href="${escapeHtml(chrome.home)}">${logo}<span>${escapeHtml(chrome.name)}</span></a>${search}${menu}</header>`
}

function navigation(chrome: SiteChrome, current: PageNode | null): string {
  const path = new Set<PageNode>()
  for (let n = current; n; n = n.parent) path.add(n)
  const item = (node: PageNode): string => {
    const children = node.children.filter((child) => child.listed)
    const anchor = `<a href="${escapeHtml(chrome.href(node))}"${node === current ? ' aria-current="page"' : ''}>${escapeHtml(node.page.title)}</a>`
    // The start page is a plain first entry; its children are the top level of the navigation.
    if (!node.parent || !children.length || !(chrome.fullNavigation || path.has(node))) return `<li>${anchor}</li>`
    const toggle = `<summary${attr('aria-label', `${chrome.texts.subpages}: ${node.page.title}`)}></summary>`
    return `<li class="tp-nav-parent">${anchor}<details${path.has(node) ? ' open' : ''}>${toggle}<ul>${children.map(item).join('')}</ul></details></li>`
  }
  const items = chrome.roots.filter((node) => node.listed).map(item)
  if (!items.length) return ''
  return `<nav class="tp-sidebar" id="tp-navigation"${attr('aria-label', chrome.texts.navigation)}><ul>${items.join('')}</ul></nav>`
}

function breadcrumbs(chrome: SiteChrome, node: PageNode | null): string {
  if (!node?.parent) return ''
  const trail: PageNode[] = []
  for (let n: PageNode | null = node.parent; n; n = n.parent) trail.unshift(n)
  const items = trail.map((n) => `<li><a href="${escapeHtml(chrome.href(n))}">${escapeHtml(n.page.title)}</a></li>`)
  items.push(`<li aria-current="page">${escapeHtml(node.page.title)}</li>`)
  return `<nav class="tp-breadcrumbs" data-pagefind-ignore${attr('aria-label', chrome.texts.breadcrumb)}><ol>${items.join('')}</ol></nav>`
}

function pager(chrome: SiteChrome, view: PageView): string {
  if (!view.previous && !view.next) return ''
  const one = (node: PageNode | null, label: string, rel: string, className: string) =>
    node
      ? `<a class="${className}" rel="${rel}" href="${escapeHtml(chrome.href(node))}"><small>${escapeHtml(label)}</small>${escapeHtml(node.page.title)}</a>`
      : ''
  return `<nav class="tp-pager"${attr('aria-label', chrome.texts.pager)}>${one(view.previous, chrome.texts.previous, 'prev', 'tp-prev')}${one(view.next, chrome.texts.next, 'next', 'tp-next')}</nav>`
}

function updated(chrome: SiteChrome, value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const text = new Intl.DateTimeFormat(chrome.language, { dateStyle: 'long', timeZone: 'UTC' }).format(date)
  return `<p class="tp-updated">${escapeHtml(chrome.texts.updated)}: <time datetime="${escapeHtml(date.toISOString())}">${escapeHtml(text)}</time></p>`
}

/** A complete page: header, navigation, content, table of contents and footer. No inline script or style. */
export function renderPage(chrome: SiteChrome, view: PageView): string {
  const icon = view.icon
    ? `<span class="tp-icon" aria-hidden="true" data-pagefind-ignore>${escapeHtml(view.icon)}</span>`
    : ''
  const aside = view.toc
    ? `<aside class="tp-aside"><h2 id="tp-toc-title">${escapeHtml(chrome.texts.onThisPage)}</h2>${view.toc}</aside>`
    : ''
  const nav = navigation(chrome, view.node)
  return `<!doctype html>
<html${attr('lang', chrome.language)}>
<head>
${head(chrome, view)}
</head>
<body>
<a class="tp-skip" href="#tp-content">${escapeHtml(chrome.texts.skip)}</a>
${header(chrome, nav !== '')}
<div class="tp-layout">
${nav}
<main class="tp-main" id="tp-content" tabindex="-1">
<article data-pagefind-body>
${view.cover ?? ''}
${breadcrumbs(chrome, view.node)}
<h1 class="tp-title">${icon}${escapeHtml(view.title)}</h1>
<div class="tp-content">${view.body}</div>
</article>
${updated(chrome, view.updatedAt)}
${pager(chrome, view)}
</main>
${aside}
</div>
${chrome.footer ? `<footer class="tp-footer">${chrome.footer}</footer>` : ''}
</body>
</html>
`
}

/**
 * A page that sends visitors on to the new address of a moved page. Works without script. Without a title for
 * link-only pages: whoever has the old address gets on, but the page is named nowhere else than on itself.
 */
export function renderRedirect(language: string, texts: Texts, target: string, title: string | null): string {
  const href = escapeHtml(target)
  const text =
    title === null
      ? `${escapeHtml(texts.movedTitle)}. <a href="${href}">${escapeHtml(texts.movedLink)}</a>`
      : `${escapeHtml(texts.redirectText)} <a href="${href}">${escapeHtml(title)}</a>.`
  return `<!doctype html>
<html${attr('lang', language)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${href}">
<link rel="canonical" href="${href}">
${NO_ICON}
<title>${escapeHtml(title ?? texts.movedTitle)}</title>
</head>
<body>
<p>${text}</p>
</body>
</html>
`
}
