import { Button, Group, Stack, Text, TextInput } from '@mantine/core'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useWhileOpen } from '../lib/gone.ts'
import { once } from '../lib/once.ts'

/** Deleting a space takes all its pages along, so the name has to be typed, as the server also requires. */
export function ConfirmName({
  id,
  name,
  message,
  action,
  run,
  onClose,
}: {
  id: string
  name: string
  message: string
  action: string
  /** Sends the request with what was typed. Tells the person about errors itself and returns false then. */
  run(typed: string): Promise<boolean>
  onClose(): void
}) {
  const { t } = useTranslation()
  const close = useWhileOpen(onClose)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const matches = typed.trim() === name
  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (!matches) return
    void once(`delete space ${id}`, async () => {
      setBusy(true)
      const done = await run(typed.trim())
      setBusy(false)
      if (done) close()
    })
  }
  return (
    <form onSubmit={submit}>
      <Stack>
        <Text fz="sm">{message}</Text>
        <TextInput
          data-autofocus
          label={t('admin.deleteSpaceType', { name })}
          value={typed}
          onChange={(e) => setTyped(e.currentTarget.value)}
          autoComplete="off"
          data-testid="delete-space-name"
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" color="red" disabled={!matches} loading={busy} data-testid="delete-space">
            {action}
          </Button>
        </Group>
      </Stack>
    </form>
  )
}
