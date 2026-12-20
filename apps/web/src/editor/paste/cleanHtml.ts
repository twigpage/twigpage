import { isValidLink } from '../menus/link/links.ts'

/** Elements that never carry content for a page, or that could run code or load something. */
const DROP =
  'script, style, noscript, iframe, frame, frameset, object, embed, applet, link, base, template, svg, math, canvas, audio, video, source, track, button, select, textarea, form, dialog, portal'

export const isOwnAddress = (src: string, origin: string): boolean => {
  if (src.startsWith('/') && !src.startsWith('//')) return true
  try {
    return new URL(src).origin === origin
  } catch {
    return false
  }
}

const fileName = (src: string): string => {
  try {
    return decodeURIComponent(new URL(src).pathname.split('/').filter(Boolean).pop() ?? src)
  } catch {
    return src
  }
}

/**
 * Cleans HTML from the clipboard before the editor reads it. Decisions:
 * - Scripts, styles, frames, forms and embedded objects are dropped with their content.
 * - Event handler attributes and `srcset` are removed; links the editor would refuse (`javascript:`, `data:`) keep
 *   their text but lose the link.
 * - Images from other sites are not loaded: a page must not depend on other hosts (published sites refuse that). They
 *   become a link to the image, named after its description. Embedded `data:` images are dropped, keeping their
 *   description as text; files are added by dropping or pasting them directly, which uploads them.
 * - Everything else stays, including Office markers and list styles, so the editor's own clean-up of Word, Excel and
 *   Google Docs content still works.
 */
export function cleanPastedHtml(html: string, origin: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  for (const element of Array.from(doc.querySelectorAll(DROP))) element.remove()
  for (const input of Array.from(doc.querySelectorAll('input'))) if (input.type !== 'checkbox') input.remove()

  const walker = doc.createTreeWalker(doc, NodeFilter.SHOW_COMMENT)
  const comments: Node[] = []
  while (walker.nextNode()) comments.push(walker.currentNode)
  for (const comment of comments) comment.parentNode?.removeChild(comment)

  for (const element of Array.from(doc.querySelectorAll('*'))) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase()
      if (name.startsWith('on') || name === 'srcset' || name === 'formaction') element.removeAttribute(attribute.name)
    }
  }

  for (const anchor of Array.from(doc.querySelectorAll('a[href]'))) {
    const href = anchor.getAttribute('href') ?? ''
    if (!isValidLink(href)) anchor.replaceWith(...Array.from(anchor.childNodes))
  }

  for (const image of Array.from(doc.querySelectorAll('img'))) {
    const src = image.getAttribute('src') ?? ''
    const alt = (image.getAttribute('alt') ?? '').trim()
    if (src && isOwnAddress(src, origin)) continue
    if (/^https?:\/\//i.test(src)) {
      const link = doc.createElement('a')
      link.setAttribute('href', src)
      link.textContent = alt || fileName(src)
      image.replaceWith(link)
    } else if (alt) image.replaceWith(doc.createTextNode(alt))
    else image.remove()
  }

  return doc.documentElement.outerHTML
}
