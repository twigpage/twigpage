/** BlockNote's colour names; the styles for light and dark mode come from BlockNote's theme variables. */
export const BLOCK_COLORS = [
  'default',
  'gray',
  'brown',
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
] as const
export type BlockColor = (typeof BLOCK_COLORS)[number]

export const isBlockColor = (value: string): value is BlockColor => (BLOCK_COLORS as readonly string[]).includes(value)
