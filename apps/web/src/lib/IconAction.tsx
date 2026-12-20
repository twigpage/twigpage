import { ActionIcon, type ActionIconProps, Tooltip } from '@mantine/core'
import type { LucideIcon } from 'lucide-react'
import type { ComponentPropsWithoutRef } from 'react'

/**
 * Button that shows only an icon. The label is the tooltip and the accessible name; `of` adds the thing it belongs
 * to for screen readers, where a list would otherwise say "Edit, Edit, Edit".
 */
export function IconAction({
  label,
  of,
  icon: Icon,
  danger,
  ...rest
}: {
  label: string
  of?: string
  icon: LucideIcon
  danger?: boolean
} & Omit<ActionIconProps, 'children'> &
  Omit<ComponentPropsWithoutRef<'button'>, keyof ActionIconProps>) {
  return (
    <Tooltip label={label}>
      <ActionIcon
        variant="subtle"
        color={danger ? 'red' : 'gray'}
        aria-label={of ? `${label}: ${of}` : label}
        {...rest}
      >
        <Icon size={15} />
      </ActionIcon>
    </Tooltip>
  )
}
