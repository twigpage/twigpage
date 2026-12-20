import { Badge, Button, Group, Popover, Text, Tooltip } from '@mantine/core'
import { parseFileRef } from '@twigpage/schema'
import { type Page, roleAtLeast } from '@twigpage/schema/api'
import { BadgeAlert, BadgeCheck, ImagePlus, Smile } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client.ts'
import { IconPicker } from '../lib/IconPicker.tsx'
import { notifyError } from '../lib/notify.ts'
import { useTime } from '../lib/time.ts'
import { useUpdatePage } from '../tree/actions.tsx'
import { TitleInput } from './TitleInput.tsx'
import { VerificationDialog } from './VerificationDialog.tsx'

/** Built-in covers: soft gradients that look good in light and dark mode and need no upload. */
export const GRADIENTS = [
  'linear-gradient(120deg, #a1c4fd 0%, #c2e9fb 100%)',
  'linear-gradient(120deg, #d4fc79 0%, #96e6a1 100%)',
  'linear-gradient(120deg, #fccb90 0%, #d57eeb 100%)',
  'linear-gradient(120deg, #f6d365 0%, #fda085 100%)',
  'linear-gradient(120deg, #89f7fe 0%, #66a6ff 100%)',
  'linear-gradient(120deg, #e0c3fc 0%, #8ec5fc 100%)',
  'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
  'linear-gradient(135deg, #2c3e50 0%, #4ca1af 100%)',
]

/** CSS background of a cover value: `gradient:<n>`, `tp-file:<id>` or an address. */
export function coverBackground(cover: string): string {
  const gradient = /^gradient:(\d+)$/.exec(cover)
  if (gradient) return GRADIENTS[Number(gradient[1]) % GRADIENTS.length]!
  const fileId = parseFileRef(cover)
  const url = fileId ? `/api/v1/files/${fileId}` : cover
  return `center / cover no-repeat url("${url.replace(/["\\\n]/g, (c) => `\\${c}`)}")`
}

export function PageHeader({ page }: { page: Page }) {
  const { t } = useTranslation()
  const update = useUpdatePage()
  const canEdit = roleAtLeast(page.role, 'edit') && !page.deletedAt
  const [iconOpen, setIconOpen] = useState(false)
  const [coverOpen, setCoverOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)

  const save = (change: Parameters<typeof update>[1]) => void update(page.id, change).catch(notifyError)
  const upload = async (file: File) => {
    setUploading(true)
    try {
      const info = await api.uploadFile(page.id, file)
      save({ cover: info.ref })
    } catch (error) {
      notifyError(error)
    } finally {
      setUploading(false)
    }
  }

  // Not a menu: the colours are a small grid, and Tab has to reach each of them.
  const coverPicker = (target: React.ReactElement) => (
    <Popover opened={coverOpen} onChange={setCoverOpen} position="bottom-end" width={260} shadow="md" trapFocus>
      <Popover.Target>{target}</Popover.Target>
      <Popover.Dropdown p="xs">
        <div className="tp-cover-choices">
          {GRADIENTS.map((g, i) => (
            <button
              key={g}
              type="button"
              className="tp-cover-choice"
              style={{ background: g }}
              aria-label={t('page.coverColour', { number: i + 1 })}
              aria-pressed={page.cover === `gradient:${i}`}
              onClick={() => save({ cover: `gradient:${i}` })}
            />
          ))}
        </div>
        <Group gap={4} mt="xs" justify="space-between">
          <Button
            size="compact-sm"
            variant="subtle"
            color="gray"
            leftSection={<ImagePlus size={15} />}
            onClick={() => {
              setCoverOpen(false)
              fileInput.current?.click()
            }}
          >
            {t('page.uploadCover')}
          </Button>
          <Button
            size="compact-sm"
            variant="subtle"
            color="gray"
            onClick={() => {
              setCoverOpen(false)
              save({ cover: null })
            }}
          >
            {t('common.remove')}
          </Button>
        </Group>
      </Popover.Dropdown>
    </Popover>
  )

  return (
    <div className="tp-page-header-wrap">
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(e) => {
          const file = e.currentTarget.files?.[0]
          e.currentTarget.value = ''
          if (file) void upload(file)
        }}
      />
      {page.cover ? (
        <div className="tp-cover" style={{ background: coverBackground(page.cover) }} data-testid="page-cover">
          {canEdit &&
            coverPicker(
              <Button
                size="compact-xs"
                variant="white"
                color="dark"
                className="tp-cover-button"
                loading={uploading}
                onClick={() => setCoverOpen((o) => !o)}
              >
                {t('page.changeCover')}
              </Button>,
            )}
        </div>
      ) : (
        <div className="tp-cover-spacer" />
      )}
      <div
        className="tp-page-content tp-page-header"
        data-full-width={page.fullWidth || undefined}
        data-has-cover={page.cover ? true : undefined}
      >
        {page.icon && (
          <IconPicker opened={iconOpen} onChange={setIconOpen} onPick={(icon) => save({ icon })} hasIcon>
            <button
              type="button"
              className="tp-page-icon"
              disabled={!canEdit}
              aria-label={t('tree.changeIcon')}
              onClick={() => setIconOpen((o) => !o)}
            >
              <PageHeaderIcon icon={page.icon} />
            </button>
          </IconPicker>
        )}
        {canEdit && (
          <Group gap={4} className="tp-header-hover-actions">
            {!page.icon && (
              <IconPicker opened={iconOpen} onChange={setIconOpen} onPick={(icon) => save({ icon })} hasIcon={false}>
                <Button
                  size="compact-sm"
                  variant="subtle"
                  color="gray"
                  leftSection={<Smile size={15} />}
                  onClick={() => setIconOpen((o) => !o)}
                >
                  {t('page.addIcon')}
                </Button>
              </IconPicker>
            )}
            {!page.cover && (
              <Button
                size="compact-sm"
                variant="subtle"
                color="gray"
                leftSection={<ImagePlus size={15} />}
                onClick={() => save({ cover: `gradient:${Math.floor(Math.random() * GRADIENTS.length)}` })}
              >
                {t('page.addCover')}
              </Button>
            )}
          </Group>
        )}
        <TitleInput page={page} readOnly={!canEdit} />
        <PageMeta page={page} />
      </div>
    </div>
  )
}

function PageHeaderIcon({ icon }: { icon: string }) {
  const fileId = parseFileRef(icon)
  if (fileId) return <img src={`/api/v1/files/${fileId}`} alt="" width={64} height={64} />
  return <span aria-hidden>{icon}</span>
}

function PageMeta({ page }: { page: Page }) {
  const { t } = useTranslation()
  const time = useTime()
  const [verifyOpen, setVerifyOpen] = useState(false)
  const author = (who: Page['updatedBy']) => {
    const name = who.user?.name ?? t('common.unknownUser')
    return who.agent ? t('page.agentEdit', { name }) : name
  }
  const v = page.verification
  return (
    <Group gap="xs" className="tp-page-meta" wrap="wrap">
      <Tooltip
        label={`${time.date(page.createdAt, true)} · ${t('page.createdBy', { name: author(page.createdBy), time: '' }).trim()}`}
      >
        <Text fz="xs" c="dimmed" data-testid="page-meta">
          {t('page.editedBy', { name: author(page.updatedBy), time: time.relative(page.updatedAt) })}
        </Text>
      </Tooltip>
      {v && v.state !== 'unverified' && (
        <Tooltip
          label={
            v.state === 'verified'
              ? [
                  t('verification.badgeVerified', {
                    name: v.verifiedBy?.name ?? t('common.unknownUser'),
                    time: v.verifiedAt ? time.relative(v.verifiedAt) : '',
                  }),
                  v.expiresAt ? t('verification.badgeExpires', { date: time.date(v.expiresAt) }) : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : t('verification.badgeExpired', { time: v.expiresAt ? time.relative(v.expiresAt) : '' })
          }
        >
          <Badge
            component="button"
            type="button"
            variant="light"
            color={v.state === 'verified' ? 'teal' : 'orange'}
            size="sm"
            radius="sm"
            leftSection={v.state === 'verified' ? <BadgeCheck size={12} /> : <BadgeAlert size={12} />}
            onClick={() => setVerifyOpen(true)}
            style={{ cursor: 'pointer', textTransform: 'none' }}
            data-testid="verification-badge"
          >
            {v.state === 'verified' ? t('verification.verified') : t('verification.expired')}
          </Badge>
        </Tooltip>
      )}
      <VerificationDialog page={page} opened={verifyOpen} onClose={() => setVerifyOpen(false)} />
    </Group>
  )
}
