import { Avatar, type AvatarProps, type ElementProps } from '@mantine/core'
import { colorOf } from './personColor.ts'

export interface AvatarPerson {
  id: string
  name: string
  avatarUrl?: string | null
}

type Props = Omit<AvatarProps, 'src' | 'name' | 'color' | 'styles'> & ElementProps<'div', keyof AvatarProps>

/** The avatar of a person. The colour comes from the id, so it is the same here, in comments and at the cursor. */
export function PersonAvatar({ user, ...rest }: Props & { user: AvatarPerson | null | undefined }) {
  return (
    <Avatar
      radius="xl"
      {...rest}
      src={user?.avatarUrl}
      name={user?.name}
      styles={{
        placeholder: { background: user ? colorOf(user.id) : 'var(--mantine-color-gray-5)', color: 'white' },
      }}
    />
  )
}
