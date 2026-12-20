import {
  ActionIcon,
  type ActionIconFactory,
  Button,
  type ButtonFactory,
  type CSSVariablesResolver,
  createTheme,
  defaultVariantColorsResolver,
  luminance,
  type MantineColorsTuple,
  type MantineThemeOverride,
  type PartialVarsResolver,
  type VariantColorsResolver,
} from '@mantine/core'
import { besideMenu, inWindow } from '../lib/room.ts'

const FALLBACK_ACCENT = '#4263eb'
const MUTED = { light: '#5f6670', dark: '#a0a0a0' }

function parseHex(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!match) return null
  const value = Number.parseInt(match[1]!, 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

const toHex = (rgb: number[]) => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`
const mix = (a: number[], b: number[], amount: number) => a.map((c, i) => c + (b[i]! - c) * amount)

/**
 * Ten shades around the instance's accent colour, light to dark, the way Mantine expects them. The given colour sits
 * at index 6, Mantine's default shade for filled elements in light mode.
 */
export function accentShades(hex: string | null | undefined): MantineColorsTuple {
  const base = parseHex(hex ?? '') ?? parseHex(FALLBACK_ACCENT)!
  const white = [255, 255, 255]
  const black = [0, 0, 0]
  const tints = [0.93, 0.85, 0.7, 0.53, 0.36, 0.18].map((amount) => toHex(mix(base, white, amount)))
  const shades = [0.12, 0.24, 0.36].map((amount) => toHex(mix(base, black, amount)))
  return [...tints, toHex(base), ...shades] as unknown as MantineColorsTuple
}

/** Contrast of two colours, 1 to 21, as the accessibility guidelines count it. */
export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

/**
 * The accent on dark surfaces. Mantine's tint is nearly as dark as the page, so buttons, badges and selected places did
 * not stand out. `tint` is as light as the muted grey on it allows (4.5:1), and `line` is a frame with a contrast of at least 3:1 to the page.
 */
export function accentOnDark(shades: MantineColorsTuple, body: string) {
  const tint = (amount: number) => toHex(mix(parseHex(body)!, parseHex(shades[5])!, amount))
  const line = [6, 5, 4, 3, 2].map((i) => shades[i]!).find((shade) => contrast(shade, body) >= 3) ?? shades[1]
  const amount = [0.3, 0.25, 0.2, 0.15, 0.1].find((a) => contrast(MUTED.dark, tint(a)) >= 4.5) ?? 0.05
  return { tint: tint(amount), hover: tint(amount + 0.08), text: shades[1], line }
}

/** Labels of buttons that only show a symbol, in the language of the app. */
export interface ThemeLabels {
  close: string
}

/**
 * Symbol buttons in grey are quiet until the pointer is on them. Red ones (delete, remove) too: a list with a red
 * symbol in every row is loud, so the colour only appears when somebody is about to click.
 */
const quietIcons: PartialVarsResolver<ActionIconFactory> = (_theme, props) => {
  const quiet = props.variant === 'subtle' && (props.color === 'gray' || props.color === 'red')
  return {
    root: quiet
      ? {
          '--ai-color': 'var(--tp-muted)',
          '--ai-hover-color': props.color === 'red' ? 'var(--mantine-color-error)' : 'var(--mantine-color-text)',
        }
      : {},
  }
}

/** Grey buttons without a frame are tools beside the content, so they are as quiet as the symbols. */
const quietButtons: PartialVarsResolver<ButtonFactory> = (_theme, props) => ({
  root:
    props.variant === 'subtle' && props.color === 'gray'
      ? { '--button-color': 'var(--tp-muted)', '--button-hover-color': 'var(--mantine-color-text)' }
      : {},
})

/**
 * Filled red buttons (delete, remove) use a darker red, on which white text is readable. Elements in the accent
 * colour have a frame in dark mode, which is only seen where they would not stand out without it.
 */
const variantColors: VariantColorsResolver = (input) => {
  const colors = defaultVariantColorsResolver(input)
  const isAccent = (input.color ?? input.theme.primaryColor) === input.theme.primaryColor
  if (isAccent && (input.variant === 'light' || input.variant === 'filled'))
    return { ...colors, border: '1px solid var(--tp-accent-line)' }
  if (input.variant !== 'filled' || input.color !== 'red') return colors
  return { ...colors, background: 'var(--mantine-color-red-9)', hover: '#b02525', color: 'white' }
}

export function buildTheme(accent: string | null | undefined, labels: ThemeLabels): MantineThemeOverride {
  const closeButtonProps = { 'aria-label': labels.close }
  return createTheme({
    primaryColor: 'accent',
    colors: { accent: accentShades(accent) },
    primaryShade: 6,
    // An installation can choose any accent. Above this brightness black text is easier to read on it than white text,
    // and whichever is used has a contrast of at least 4.5:1.
    autoContrast: true,
    luminanceThreshold: 0.179,
    variantColorResolver: variantColors,
    // Defined once in styles/app.css, so the editor, which has its own Mantine provider, uses the same family.
    fontFamily: 'var(--tp-font-family)',
    fontFamilyMonospace: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
    headings: { fontWeight: '650' },
    // Buttons and labels: Mantine's 600 looks heavy in this typeface.
    fontWeights: { medium: '550' },
    defaultRadius: 'md',
    cursorType: 'pointer',
    focusRing: 'auto',
    components: {
      ActionIcon: ActionIcon.extend({ vars: quietIcons }),
      Button: Button.extend({ defaultProps: { radius: 'md' }, vars: quietButtons }),
      Modal: {
        defaultProps: {
          radius: 'lg',
          overlayProps: { backgroundOpacity: 0.3 },
          transitionProps: { duration: 120 },
          closeButtonProps,
        },
        classNames: { title: 'tp-dialog-title' },
      },
      Drawer: { defaultProps: { overlayProps: { backgroundOpacity: 0.3 }, closeButtonProps } },
      Notification: { defaultProps: { closeButtonProps } },
      Tooltip: { defaultProps: { openDelay: 400, withArrow: false } },
      // Lists open on a click, the arrow keys or typing, not because the cursor arrives in the field.
      Select: { defaultProps: { openOnFocus: false } },
      MultiSelect: { defaultProps: { openOnFocus: false } },
      // The focus placeholder is a child that a menu must not have. Without it, the first item gets the focus.
      Menu: { defaultProps: { radius: 'md', shadow: 'md', withInitialFocusPlaceholder: false } },
      // All menus, lists and small windows, also those of fields: they end at the edge of the window and scroll then.
      Popover: { defaultProps: { middlewares: inWindow } },
      // A menu inside of another one is drawn outside of it, so the first one can scroll without cutting it off.
      MenuSub: { defaultProps: { middlewares: besideMenu, floatingStrategy: 'fixed' } },
    },
  })
}

/**
 * App-wide colours, so sidebar and content look the same in every part of the app. The muted greys are darker (in dark
 * mode lighter) than Mantine's, which are too faint to read on the sidebar: at least 4.5:1 on every surface.
 */
export const cssVariablesResolver: CSSVariablesResolver = (theme) => {
  const accent = accentOnDark(theme.colors[theme.primaryColor]!, theme.colors.dark[7])
  const tinted = `--mantine-color-${theme.primaryColor}-light`
  return {
    variables: {},
    light: {
      '--mantine-color-text': '#24272b',
      '--mantine-color-dimmed': MUTED.light,
      '--mantine-color-placeholder': '#70777f',
      '--mantine-color-error': theme.colors.red[9],
      '--mantine-color-red-text': theme.colors.red[9],
      // Menus write "Delete" in this shade, in both schemes.
      '--mantine-color-red-6': theme.colors.red[9],
      // Text of badges and notes on their light tint: Mantine's shades miss 4.5:1 for these colours.
      '--mantine-color-teal-light-color': '#076a4c',
      '--mantine-color-green-light-color': '#1d6630',
      '--mantine-color-orange-light-color': '#a63a06',
      '--mantine-color-yellow-light-color': '#7a4d00',
      '--tp-sidebar-bg': theme.colors.gray[0],
      '--tp-hover': 'rgba(55, 53, 47, 0.06)',
      '--tp-active': 'rgba(55, 53, 47, 0.1)',
      '--tp-border': theme.colors.gray[2],
      '--tp-muted': MUTED.light,
      '--tp-accent-line': 'transparent',
    },
    dark: {
      '--mantine-color-dimmed': MUTED.dark,
      '--mantine-color-placeholder': '#919191',
      '--mantine-color-error': theme.colors.red[4],
      '--mantine-color-red-6': theme.colors.red[4],
      // Mantine's tint of grey is nearly black here; notes, badges and hovered buttons have to be lighter than the page.
      '--mantine-color-gray-light': 'rgba(255, 255, 255, 0.08)',
      '--mantine-color-gray-light-hover': 'rgba(255, 255, 255, 0.12)',
      '--mantine-color-gray-light-color': theme.colors.dark[0],
      // The same for red: a notice should stand out, not glow.
      '--mantine-color-red-light': 'rgba(250, 82, 82, 0.16)',
      '--mantine-color-red-light-hover': 'rgba(250, 82, 82, 0.22)',
      '--mantine-color-red-light-color': theme.colors.red[3],
      '--tp-sidebar-bg': theme.colors.dark[8],
      '--tp-hover': 'rgba(255, 255, 255, 0.055)',
      '--tp-active': 'rgba(255, 255, 255, 0.09)',
      '--tp-border': theme.colors.dark[5],
      '--tp-muted': MUTED.dark,
      [tinted]: accent.tint,
      [`${tinted}-hover`]: accent.hover,
      [`${tinted}-color`]: accent.text,
      '--tp-accent-line': accent.line,
    },
  }
}
