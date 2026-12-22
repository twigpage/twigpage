/** Default design of a published site: calm, readable, light and dark by system preference. */
export function baseCss(accent: string | null): string {
  const accentLight = accent ?? '#2f6f5e'
  return `
:root {
  --tp-accent: ${accentLight};
  --tp-bg: #fcfcfb;
  --tp-surface: #f4f4f1;
  --tp-border: #e3e3de;
  --tp-text: #1f2328;
  --tp-muted: #5c6370;
  --tp-link: color-mix(in srgb, var(--tp-accent) 85%, #000);
  --tp-code-bg: #ffffff;
  --tp-radius: 8px;
  --tp-sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif;
  --tp-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root {
    --tp-bg: #16181b;
    --tp-surface: #1e2125;
    --tp-border: #2e3238;
    --tp-text: #e6e6e3;
    --tp-muted: #a0a6b0;
    --tp-link: color-mix(in srgb, var(--tp-accent) 55%, #fff);
    --tp-code-bg: #1c1f23;
  }
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; scroll-padding-top: 4.5rem; }
body {
  margin: 0; background: var(--tp-bg); color: var(--tp-text); font-family: var(--tp-sans);
  font-size: 1.0625rem; line-height: 1.65; text-rendering: optimizeLegibility; -webkit-font-smoothing: antialiased;
}
a { color: var(--tp-link); text-decoration-thickness: 1px; text-underline-offset: 0.18em; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 2px solid var(--tp-accent); outline-offset: 2px; border-radius: 3px; }
img, video { max-width: 100%; height: auto; }
.tp-sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.tp-skip { position: absolute; left: 1rem; top: -3rem; z-index: 20; background: var(--tp-accent); color: #fff; padding: .5rem .9rem; border-radius: var(--tp-radius); }
.tp-skip:focus { top: .75rem; }

/* Header */
.tp-header {
  position: sticky; top: 0; z-index: 10; display: flex; align-items: center; gap: 1rem; min-height: 3.5rem;
  padding: .5rem clamp(1rem, 3vw, 2rem); background: color-mix(in srgb, var(--tp-bg) 88%, transparent);
  backdrop-filter: saturate(1.4) blur(10px); -webkit-backdrop-filter: saturate(1.4) blur(10px);
  border-bottom: 1px solid var(--tp-border);
}
.tp-brand { display: inline-flex; align-items: center; gap: .6rem; color: var(--tp-text); text-decoration: none; font-weight: 650; font-size: 1.05rem; letter-spacing: -0.01em; min-width: 0; }
.tp-brand img { height: 1.9rem; width: auto; }
.tp-brand span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tp-search { margin-left: auto; width: min(22rem, 45vw); position: relative; }
.tp-search .pagefind-ui {
  --pagefind-ui-scale: .72; --pagefind-ui-primary: var(--tp-accent); --pagefind-ui-text: var(--tp-text);
  --pagefind-ui-background: var(--tp-bg); --pagefind-ui-border: var(--tp-border); --pagefind-ui-tag: var(--tp-surface);
  --pagefind-ui-border-width: 1px; --pagefind-ui-border-radius: 8px; --pagefind-ui-font: var(--tp-sans);
}
.tp-search .pagefind-ui__search-input { color: var(--tp-text); }
.tp-search .pagefind-ui__search-input::placeholder { color: var(--tp-muted); opacity: 1; }
.tp-search .pagefind-ui__drawer {
  position: absolute; top: calc(100% + .4rem); right: 0; width: min(34rem, calc(100vw - 2rem)); max-height: 70vh; overflow-y: auto;
  padding: 0 1rem 1rem; background: var(--tp-bg); border: 1px solid var(--tp-border); border-radius: var(--tp-radius);
  box-shadow: 0 12px 32px rgba(0, 0, 0, .14);
}
.tp-search .pagefind-ui__drawer:empty { display: none; }
.tp-search .pagefind-ui__result-link { color: var(--tp-link); }
.tp-search mark { background: color-mix(in srgb, var(--tp-accent) 25%, transparent); color: inherit; }
.tp-nav-toggle { display: none; position: absolute; opacity: 0; pointer-events: none; }
.tp-nav-button { display: none; margin-left: .25rem; padding: .35rem .7rem; border: 1px solid var(--tp-border); border-radius: var(--tp-radius); cursor: pointer; color: var(--tp-text); font-size: .95rem; user-select: none; }
.tp-nav-toggle:focus-visible + .tp-nav-button { outline: 2px solid var(--tp-accent); outline-offset: 2px; }

/* Layout */
.tp-layout { display: grid; grid-template-columns: 16.5rem minmax(0, 1fr) 14rem; gap: clamp(1.5rem, 3vw, 3rem); max-width: 90rem; margin: 0 auto; padding: 0 clamp(1rem, 3vw, 2rem); }
.tp-sidebar { position: sticky; top: 3.5rem; align-self: start; max-height: calc(100vh - 3.5rem); overflow-y: auto; padding: 1.75rem 0 2rem; font-size: .94rem; }
.tp-sidebar ul { list-style: none; margin: 0; padding: 0; }
.tp-sidebar ul ul { margin-left: .85rem; padding-left: .6rem; border-left: 1px solid var(--tp-border); }
.tp-sidebar a { display: block; padding: .28rem .6rem; border-radius: 6px; color: var(--tp-muted); text-decoration: none; line-height: 1.4; }
.tp-sidebar a:hover { color: var(--tp-text); background: var(--tp-surface); }
.tp-sidebar a[aria-current="page"] { color: var(--tp-text); background: color-mix(in srgb, var(--tp-accent) 13%, transparent); font-weight: 600; }
.tp-sidebar li { position: relative; }
.tp-nav-parent > a { padding-right: 2.2rem; }
/* The toggle sits on the right of the page link; a link inside <summary> would be a control within a control. */
.tp-sidebar details > summary { position: absolute; top: 0; right: 0; width: 2rem; height: 2rem; display: flex; align-items: center; justify-content: center; list-style: none; cursor: pointer; border-radius: 6px; }
.tp-sidebar details > summary:hover { background: var(--tp-surface); }
.tp-sidebar details > summary::-webkit-details-marker { display: none; }
.tp-sidebar details > summary::after { content: ""; width: .42rem; height: .42rem; margin-top: -.15rem; border-right: 1.5px solid var(--tp-muted); border-bottom: 1.5px solid var(--tp-muted); transform: rotate(-45deg); transition: transform .15s; }
.tp-sidebar details[open] > summary::after { transform: rotate(45deg); }
.tp-main { min-width: 0; padding: 2rem 0 4rem; max-width: 46rem; }
/* A long word or address wraps instead of making the whole page scroll sideways. */
.tp-main, .tp-sidebar, .tp-aside, .tp-footer { overflow-wrap: anywhere; }
.tp-aside { position: sticky; top: 3.5rem; align-self: start; padding: 2rem 0; font-size: .88rem; max-height: calc(100vh - 3.5rem); overflow-y: auto; }
.tp-aside h2 { font-size: .78rem; text-transform: uppercase; letter-spacing: .06em; color: var(--tp-muted); margin: 0 0 .6rem; }
.tp-toc ul { list-style: none; margin: 0; padding: 0; }
.tp-toc a { display: block; padding: .2rem 0; color: var(--tp-muted); text-decoration: none; line-height: 1.4; }
.tp-toc a:hover { color: var(--tp-link); }
.tp-toc .tp-toc-2 { padding-left: .8rem; }
.tp-toc .tp-toc-3 { padding-left: 1.6rem; }
.tp-main .tp-toc { background: var(--tp-surface); border-radius: var(--tp-radius); padding: .8rem 1.1rem; margin: 1rem 0 1.5rem; }
.tp-content .tp-toc ul { padding-left: 0; margin: 0; }
.tp-content .tp-toc li { margin: 0; }

@media (max-width: 75rem) {
  .tp-layout { grid-template-columns: 15rem minmax(0, 1fr); }
  .tp-aside { display: none; }
}
@media (max-width: 52rem) {
  .tp-layout { display: block; }
  .tp-nav-button { display: inline-block; }
  .tp-nav-toggle { display: block; }
  .tp-sidebar { display: none; position: static; max-height: none; padding: .5rem 0 1rem; border-bottom: 1px solid var(--tp-border); }
  body:has(.tp-nav-toggle:checked) .tp-sidebar { display: block; }
  .tp-main { padding-top: 1.25rem; }
  .tp-search { width: auto; flex: 1; }
  .tp-brand span { max-width: 40vw; }
  body { font-size: 1rem; }
}

/* Page head */
.tp-breadcrumbs ol { display: flex; flex-wrap: wrap; gap: .3rem; list-style: none; margin: 0 0 .75rem; padding: 0; font-size: .88rem; color: var(--tp-muted); }
.tp-breadcrumbs li + li::before { content: "/"; margin-right: .3rem; color: var(--tp-border); }
.tp-breadcrumbs a { color: var(--tp-muted); text-decoration: none; }
.tp-breadcrumbs a:hover { color: var(--tp-link); }
.tp-title { font-size: clamp(1.9rem, 4vw, 2.5rem); line-height: 1.2; letter-spacing: -0.022em; margin: 0 0 1.5rem; font-weight: 700; }
.tp-title .tp-icon { margin-right: .4rem; }
.tp-cover { display: block; width: 100%; height: clamp(8rem, 22vw, 13rem); object-fit: cover; border-radius: .6rem; margin: 0 0 1.5rem; }
.tp-cover-0 { background: linear-gradient(120deg, #a1c4fd 0%, #c2e9fb 100%); }
.tp-cover-1 { background: linear-gradient(120deg, #d4fc79 0%, #96e6a1 100%); }
.tp-cover-2 { background: linear-gradient(120deg, #fccb90 0%, #d57eeb 100%); }
.tp-cover-3 { background: linear-gradient(120deg, #f6d365 0%, #fda085 100%); }
.tp-cover-4 { background: linear-gradient(120deg, #89f7fe 0%, #66a6ff 100%); }
.tp-cover-5 { background: linear-gradient(120deg, #e0c3fc 0%, #8ec5fc 100%); }
.tp-cover-6 { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); }
.tp-cover-7 { background: linear-gradient(135deg, #2c3e50 0%, #4ca1af 100%); }
.tp-updated { margin-top: 3rem; color: var(--tp-muted); font-size: .88rem; }

/* Content */
.tp-content > :first-child { margin-top: 0; }
.tp-content h2, .tp-content h3, .tp-content h4, .tp-content h5, .tp-content h6 { line-height: 1.3; letter-spacing: -0.012em; margin: 2.2em 0 .6em; font-weight: 650; }
.tp-content h2 { font-size: 1.6rem; padding-bottom: .3rem; border-bottom: 1px solid var(--tp-border); }
.tp-content h3 { font-size: 1.3rem; }
.tp-content h4 { font-size: 1.12rem; }
.tp-content h5, .tp-content h6 { font-size: 1rem; }
.tp-anchor { margin-left: .4rem; color: var(--tp-border); text-decoration: none; opacity: 0; font-weight: 400; }
:is(h2, h3, h4, h5, h6):hover .tp-anchor { opacity: 1; }
.tp-content p { margin: .8em 0; }
.tp-content ul, .tp-content ol { padding-left: 1.5rem; margin: .6em 0; }
.tp-content li { margin: .25em 0; }
.tp-content li > ul, .tp-content li > ol { margin: .2em 0; }
.tp-checklist { list-style: none; padding-left: .2rem !important; }
.tp-check { display: block; position: relative; padding-left: 1.75rem; }
.tp-checkbox { position: absolute; left: 0; top: .3em; width: 1.05rem; height: 1.05rem; border: 1.5px solid var(--tp-muted); border-radius: 4px; }
.tp-checked > .tp-checkbox { background: var(--tp-accent); border-color: var(--tp-accent); }
.tp-checked > .tp-checkbox::after { content: ""; position: absolute; left: .3rem; top: .08rem; width: .3rem; height: .58rem; border: solid #fff; border-width: 0 2px 2px 0; transform: rotate(45deg); }
.tp-checked { color: var(--tp-muted); text-decoration: line-through; text-decoration-color: color-mix(in srgb, var(--tp-muted) 60%, transparent); }
.tp-indent { margin-left: 1.5rem; }
blockquote { margin: 1.2em 0; padding: .1em 1.1rem; border-left: 3px solid var(--tp-accent); color: var(--tp-muted); }
hr { border: 0; border-top: 1px solid var(--tp-border); margin: 2.2em 0; }
code { font-family: var(--tp-mono); font-size: .88em; background: var(--tp-code-bg); border: 1px solid var(--tp-border); border-radius: 5px; padding: .1em .35em; }
.tp-code { margin: 1.2em 0; }
.tp-code pre { margin: 0; padding: 1rem 1.1rem; overflow-x: auto; border: 1px solid var(--tp-border); border-radius: var(--tp-radius); background: var(--tp-code-bg); font-size: .88rem; line-height: 1.55; tab-size: 4; }
.tp-code pre code { background: none; border: 0; padding: 0; font-size: inherit; }
.shiki, .shiki span { color: var(--shiki-light); }
.shiki { background-color: var(--tp-code-bg) !important; }
@media (prefers-color-scheme: dark) { .shiki, .shiki span { color: var(--shiki-dark) !important; } }
details.tp-toggle { margin: .6em 0; }
details.tp-toggle > summary { cursor: pointer; padding: .15rem 0; }
details.tp-toggle > summary > :is(h2, h3, h4, h5, h6) { display: inline; }
details.tp-toggle > :not(summary) { margin-left: 1.25rem; }
.tp-callout { display: flex; gap: .8rem; margin: 1.2em 0; padding: .9rem 1.1rem; border-radius: var(--tp-radius); background: var(--tp-surface); }
.tp-callout-icon { font-size: 1.2rem; line-height: 1.5; }
.tp-callout-body { min-width: 0; flex: 1; }
.tp-callout-body > p:first-child { margin-top: 0; }
.tp-callout-body > :last-child { margin-bottom: 0; }
.tp-columns { display: grid; gap: 1.5rem; margin: 1em 0; }
.tp-column > :first-child { margin-top: 0; }
/* Beats the width classes of the style sheet, which also carry !important. */
@media (max-width: 40rem) { .tp-content .tp-columns[class] { grid-template-columns: minmax(0, 1fr) !important; } }
.tp-table { margin: 1.2em 0; overflow-x: auto; border: 1px solid var(--tp-border); border-radius: var(--tp-radius); }
/* Cells keep their words whole where they can: a wide table scrolls in its box rather than squeezing every column. */
.tp-table :is(th, td, caption) { overflow-wrap: break-word; }
.tp-table table { border-collapse: collapse; width: 100%; font-size: .94rem; }
.tp-table caption { text-align: left; font-weight: 600; padding: .6rem .8rem; }
.tp-table th, .tp-table td { padding: .5rem .8rem; border-bottom: 1px solid var(--tp-border); border-right: 1px solid var(--tp-border); vertical-align: top; text-align: left; }
.tp-table tr > :last-child { border-right: 0; }
.tp-table tbody tr:last-child > * { border-bottom: 0; }
.tp-table thead th { background: var(--tp-surface); font-weight: 600; }
.tp-table tbody th { font-weight: 600; }
.tp-tag { display: inline-block; padding: 0 .45rem; border-radius: 4px; font-size: .88em; background: var(--tp-surface); }
.tp-figure { margin: 1.4em 0; }
.tp-figure img, .tp-figure video { display: block; border-radius: 6px; }
.tp-figure audio { width: 100%; }
.tp-figure figcaption { margin-top: .45rem; color: var(--tp-muted); font-size: .9rem; }
.tp-figure.tp-align-center { text-align: center; } .tp-figure.tp-align-center > * { margin-left: auto; margin-right: auto; }
.tp-figure.tp-align-right { text-align: right; } .tp-figure.tp-align-right > * { margin-left: auto; }
.tp-file a { font-weight: 500; }
.tp-file-size { color: var(--tp-muted); font-size: .88rem; }
.tp-diagram { margin: 1.4em 0; overflow-x: auto; text-align: center; }
.tp-diagram svg { max-width: 100%; height: auto; }
@media (prefers-color-scheme: dark) { .tp-diagram > svg { background: #f6f6f3; border-radius: var(--tp-radius); padding: .75rem; } }
.tp-math { margin: 1.2em 0; overflow-x: auto; overflow-y: hidden; }
/* Hidden text for screen readers is placed within its scrolling box, not on the page, which it would widen. */
.tp-table, .tp-code pre, .tp-diagram, .tp-math { position: relative; }
.tp-bookmark { display: flex; flex-direction: column; gap: .15rem; margin: 1em 0; padding: .85rem 1rem; border: 1px solid var(--tp-border); border-radius: var(--tp-radius); text-decoration: none; color: var(--tp-text); }
.tp-bookmark:hover { border-color: var(--tp-accent); }
.tp-bookmark-title { font-weight: 600; }
.tp-bookmark-text { color: var(--tp-muted); font-size: .92rem; }
.tp-bookmark-host { color: var(--tp-link); font-size: .85rem; }
.tp-child-pages { list-style: none; padding: 0 !important; display: grid; gap: .5rem; }
.tp-child-pages a { display: block; padding: .6rem .9rem; border: 1px solid var(--tp-border); border-radius: var(--tp-radius); text-decoration: none; color: var(--tp-text); }
.tp-child-pages a:hover { border-color: var(--tp-accent); }
.tp-mention { color: var(--tp-link); font-weight: 500; }
.tp-unknown { padding: .6rem .9rem; border: 1px dashed var(--tp-border); border-radius: var(--tp-radius); color: var(--tp-muted); }
.tp-align-center { text-align: center; } .tp-align-right { text-align: right; } .tp-align-justify { text-align: justify; }

/* Pager and footer */
.tp-pager { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; margin-top: 3rem; }
.tp-pager a { display: block; padding: .8rem 1rem; border: 1px solid var(--tp-border); border-radius: var(--tp-radius); text-decoration: none; color: var(--tp-text); }
.tp-pager a:hover { border-color: var(--tp-accent); }
.tp-pager small { display: block; color: var(--tp-muted); font-size: .8rem; }
.tp-pager .tp-next { grid-column: 2; text-align: right; }
.tp-footer { border-top: 1px solid var(--tp-border); color: var(--tp-muted); font-size: .9rem; padding: 1.5rem clamp(1rem, 3vw, 2rem); text-align: center; }
.tp-footer p { margin: .3em 0; }
.tp-notfound { text-align: center; padding: 4rem 0; }

/* Colours */
.tp-c-gray { color: #787774; } .tp-c-brown { color: #9f6b53; } .tp-c-orange { color: #d9730d; } .tp-c-yellow { color: #b8860b; }
.tp-c-green { color: #448361; } .tp-c-blue { color: #337ea9; } .tp-c-purple { color: #9065b0; } .tp-c-pink { color: #c14c8a; } .tp-c-red { color: #d44c47; }
.tp-bg-gray { background: #f1f1ef; } .tp-bg-brown { background: #f4eeee; } .tp-bg-orange { background: #fbecdd; } .tp-bg-yellow { background: #fbf3db; }
.tp-bg-green { background: #edf3ec; } .tp-bg-blue { background: #e7f3f8; } .tp-bg-purple { background: #f6f3f9; } .tp-bg-pink { background: #faf1f5; } .tp-bg-red { background: #fdebec; }
/* Text on a coloured background keeps a little distance from the edge of the colour. */
.tp-content :is(p, h1, h2, h3, h4, h5, h6, li)[class*="tp-bg-"] { padding: .15em .5em; border-radius: 6px; }
.tp-content li.tp-check[class*="tp-bg-"] { padding-left: 2.1rem; }
.tp-check[class*="tp-bg-"] > .tp-checkbox { left: .45rem; }
@media (prefers-color-scheme: dark) {
  .tp-c-gray { color: #9b9b9b; } .tp-c-brown { color: #ba856f; } .tp-c-orange { color: #c77d48; } .tp-c-yellow { color: #ca9849; }
  .tp-c-green { color: #529e72; } .tp-c-blue { color: #5e87c9; } .tp-c-purple { color: #9d68d3; } .tp-c-pink { color: #d15796; } .tp-c-red { color: #df5452; }
  .tp-bg-gray { background: #2f2f2f; } .tp-bg-brown { background: #4a3228; } .tp-bg-orange { background: #5c3b23; } .tp-bg-yellow { background: #564328; }
  .tp-bg-green { background: #243d30; } .tp-bg-blue { background: #143a4e; } .tp-bg-purple { background: #3c2d49; } .tp-bg-pink { background: #4e2c3c; } .tp-bg-red { background: #522e2a; }
}
@media print {
  .tp-header, .tp-sidebar, .tp-aside, .tp-pager, .tp-skip { display: none !important; }
  .tp-layout { display: block; }
}
`
}

/** Starts the Pagefind search box. A separate file, because a strict policy forbids inline scripts. */
export const SEARCH_SCRIPT = `window.addEventListener('DOMContentLoaded', function () {
  var element = document.getElementById('tp-search');
  if (!element || typeof PagefindUI === 'undefined') return;
  new PagefindUI({ element: element, showSubResults: true, showImages: false, bundlePath: element.getAttribute('data-bundle') });
  // The search field has only a placeholder; give it a proper name for assistive technology.
  var input = element.querySelector('input');
  if (input) input.setAttribute('aria-label', element.getAttribute('data-label') || 'Search');
});
`
