import { Popover, SimpleGrid, Tooltip, UnstyledButton } from '@mantine/core'
import { useTranslation } from 'react-i18next'
import { BLOCK_COLORS } from '../shared/colors.ts'
import { EmojiPicker } from '../shared/EmojiPicker.tsx'

interface Props {
  color: string
  colorNames: Record<string, string>
  onColor: (color: string) => void
  onIcon: (icon: string) => void
  onClose: () => void
}

/** Colour and icon of a callout. Rendered next to the icon, which it uses as its anchor, while it is open. */
export function CalloutMenu({ color: current, colorNames, onColor, onIcon, onClose }: Props) {
  const { t } = useTranslation()
  return (
    <Popover opened onDismiss={onClose} position="bottom-start" trapFocus shadow="md" withinPortal>
      <Popover.Target>
        <span className="tp-callout-anchor" />
      </Popover.Target>
      <Popover.Dropdown>
        <div className="tp-callout-colors" role="radiogroup" aria-label={t('editor.blocks.callout.color')}>
          <SimpleGrid cols={10} spacing={4}>
            {BLOCK_COLORS.map((color) => (
              <Tooltip key={color} label={colorNames[color]}>
                <UnstyledButton
                  role="radio"
                  aria-checked={current === color}
                  aria-label={colorNames[color]}
                  className="tp-callout-swatch"
                  data-tp-color={color}
                  onClick={() => onColor(color)}
                  data-testid={`callout-color-${color}`}
                />
              </Tooltip>
            ))}
          </SimpleGrid>
        </div>
        <EmojiPicker onPick={onIcon} />
      </Popover.Dropdown>
    </Popover>
  )
}
