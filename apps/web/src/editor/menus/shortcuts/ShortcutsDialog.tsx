import { Code, Group, Kbd, SimpleGrid, Stack, Table, Text, Title } from '@mantine/core'
import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal } from '../../../lib/Modal.tsx'
import { useEditorEnv } from '../../context.tsx'
import { setMenus, useMenus } from '../store.ts'
import { isMac, SHORTCUT_GROUPS, shortcutKeys } from './shortcuts.ts'

export function ShortcutsDialog() {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const open = useMenus(editor, (state) => state.shortcutsOpen)
  const mac = isMac()
  return (
    <Modal
      opened={open}
      onClose={() => setMenus(editor, { shortcutsOpen: false })}
      title={t('editor.menus.shortcuts.title')}
      size="xl"
      data-testid="shortcuts-dialog"
    >
      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xl">
        {SHORTCUT_GROUPS.map((group) => (
          <Stack key={group.key} gap={6}>
            <Title order={4} size="h6">
              {t(`editor.menus.shortcuts.groups.${group.key}`)}
            </Title>
            <Table verticalSpacing={4} horizontalSpacing={0} withRowBorders={false}>
              <Table.Tbody>
                {group.shortcuts.map((shortcut) => (
                  <Table.Tr key={shortcut.key + shortcut.keys}>
                    <Table.Td>
                      <Text size="sm">{t(`editor.menus.shortcuts.items.${shortcut.key}`)}</Text>
                    </Table.Td>
                    <Table.Td ta="right">
                      {shortcut.typed ? (
                        <Code>{shortcut.keys.trimEnd() + (shortcut.keys.endsWith(' ') ? ' ␣' : '')}</Code>
                      ) : (
                        <Group gap={3} justify="flex-end" wrap="nowrap">
                          {shortcutKeys(shortcut.keys, mac).map((key, index) => (
                            // Keys of one shortcut never change order, so the position is a stable key.
                            // biome-ignore lint/suspicious/noArrayIndexKey: fixed list
                            <Fragment key={`${key}-${index}`}>
                              {index > 0 && !mac ? (
                                <Text span size="xs" c="dimmed">
                                  +
                                </Text>
                              ) : null}
                              <Kbd size="xs">{key}</Kbd>
                            </Fragment>
                          ))}
                        </Group>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Stack>
        ))}
      </SimpleGrid>
    </Modal>
  )
}
