import type { CSSProperties } from 'react'

/**
 * Shows markup made by KaTeX (with `trust: false`) or Mermaid (with `securityLevel: 'strict'`). Both libraries
 * escape the source themselves and leave out scripts and links, so their output is safe to insert. Nothing else
 * may use this component.
 */
export function RenderedMarkup(props: { html: string; className?: string; inline?: boolean; style?: CSSProperties }) {
  const Tag = props.inline ? 'span' : 'div'
  // biome-ignore lint/security/noDangerouslySetInnerHtml: output of KaTeX and Mermaid in their safe modes, see above
  return <Tag className={props.className} style={props.style} dangerouslySetInnerHTML={{ __html: props.html }} />
}
