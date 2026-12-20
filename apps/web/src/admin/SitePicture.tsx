import { Button, FileButton, Group, Input, Stack, Text } from '@mantine/core'
import { ImagePlus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { hasCode } from '../api/errors.ts'
import { notifyError } from '../lib/notify.ts'

/** Pictures that browsers show on every website. The server recognises the type from the content, not from the name. */
const TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/svg+xml',
  'image/x-icon',
])
const ACCEPT = [...TYPES, '.ico', '.svg'].join(',')

interface Props {
  label: string
  description: string
  fileId: string | null
  /**
   * Start page of the site. Every file belongs to a page: whoever may read that page may read the picture, and the
   * start page is public with the site anyway.
   */
  pageId: string | null
  testId: string
  onChange(fileId: string | null): void
}

/** Chooses, shows and removes a picture of a website: its logo or the icon in the browser's tab. */
export function SitePicture({ label, description, fileId, pageId, testId, onChange }: Props) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // The id, not a flag: another picture gets another chance.
  const [broken, setBroken] = useState<string | null>(null)

  const choose = async (file: File | null) => {
    if (!file || !pageId) return
    setBusy(true)
    setProblem(null)
    try {
      const info = await api.uploadFile(pageId, file)
      if (TYPES.has(info.mime)) onChange(info.id)
      else setProblem(t('admin.publish.pictureWrongType'))
    } catch (error) {
      if (hasCode(error, 'forbidden')) setProblem(t('admin.publish.pictureForbidden'))
      else if (hasCode(error, 'unsupported_type')) setProblem(t('admin.publish.pictureWrongType'))
      else notifyError(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Stack gap={4} role="group" aria-label={label} data-testid={testId}>
      <div>
        <Input.Label component="div">{label}</Input.Label>
        <Input.Description>{description}</Input.Description>
      </div>
      <Group gap="sm" wrap="nowrap" mt={4}>
        <div className="tp-site-picture">
          {fileId && broken !== fileId ? (
            <img src={`/api/v1/files/${fileId}`} alt={label} onError={() => setBroken(fileId)} />
          ) : (
            <ImagePlus size={18} strokeWidth={1.5} aria-hidden />
          )}
        </div>
        <Group gap={4}>
          <FileButton onChange={(file) => void choose(file)} accept={ACCEPT} disabled={!pageId}>
            {(props) => (
              <Button {...props} size="compact-sm" variant="default" loading={busy} disabled={!pageId}>
                {t(fileId ? 'admin.publish.pictureReplace' : 'admin.publish.pictureChoose')}
              </Button>
            )}
          </FileButton>
          {fileId && (
            <Button size="compact-sm" variant="subtle" color="gray" onClick={() => onChange(null)}>
              {t('common.remove')}
            </Button>
          )}
        </Group>
      </Group>
      {!pageId && (
        <Text fz="xs" c="dimmed">
          {t('admin.publish.pictureNeedsRoot')}
        </Text>
      )}
      {fileId && broken === fileId && (
        <Text fz="xs" c="dimmed">
          {t('admin.publish.pictureHidden')}
        </Text>
      )}
      {problem && (
        <Text fz="xs" c="red" role="alert">
          {problem}
        </Text>
      )}
    </Stack>
  )
}
