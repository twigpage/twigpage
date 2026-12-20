/** Splits a snippet with `<<match>>` markers into plain text and marked parts. Never interprets HTML. */
export function parseSnippet(snippet: string): { text: string; match: boolean }[] {
  const parts: { text: string; match: boolean }[] = []
  let rest = snippet
  while (rest.length) {
    const start = rest.indexOf('<<')
    if (start < 0) break
    const end = rest.indexOf('>>', start + 2)
    if (end < 0) break
    if (start > 0) parts.push({ text: rest.slice(0, start), match: false })
    parts.push({ text: rest.slice(start + 2, end), match: true })
    rest = rest.slice(end + 2)
  }
  if (rest) parts.push({ text: rest, match: false })
  return parts.filter((p) => p.text)
}

export function Snippet({ text }: { text: string }) {
  return (
    <>
      {parseSnippet(text).map((part, i) =>
        part.match ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts never reorder
          <mark key={i}>{part.text}</mark>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts never reorder
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  )
}
