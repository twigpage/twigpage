/** Colours for cursors and avatars. Readable with white text (4.5 : 1), distinct from each other in light and dark mode. */
export const PERSON_COLORS = [
  '#c2410c',
  '#2a7f3a',
  '#1971c2',
  '#9c36b5',
  '#c2255c',
  '#0b7285',
  '#946200',
  '#5f3dc4',
  '#087f5b',
  '#a61e4d',
] as const

/** The same person gets the same colour in every browser and on every page. */
export function colorOf(userId: string): string {
  let hash = 0
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) | 0
  return PERSON_COLORS[Math.abs(hash) % PERSON_COLORS.length]!
}
