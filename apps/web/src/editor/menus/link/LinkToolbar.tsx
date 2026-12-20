import {
  DeleteLinkButton,
  EditLinkButton,
  LinkToolbar,
  LinkToolbarController,
  type LinkToolbarProps,
  useComponentsContext,
} from '@blocknote/react'
import { notifications } from '@mantine/notifications'
import { Copy, ExternalLink } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { copyText } from '../../../lib/clipboard.ts'
import { absolutePageUrl } from '../../../lib/page-url.ts'
import { navigateToPage } from '../navigation.tsx'
import { ownPageFromUrl } from './links.ts'

/** Opens a link: pages of this installation in the app, everything else in a new tab. */
export function openLink(url: string, newTab = false): void {
  const own = ownPageFromUrl(url)
  if (own && !newTab) {
    navigateToPage(own.pageId, own.blockId)
    return
  }
  const target = own ? absolutePageUrl(own.pageId, null, own.blockId) : url
  window.open(target, '_blank', 'noopener,noreferrer')
}

/** The address people can use outside the editor; `tp-page:` references become normal addresses. */
export function shareableUrl(url: string): string {
  const own = ownPageFromUrl(url)
  return own ? absolutePageUrl(own.pageId, null, own.blockId) : url
}

function OpenButton({ url }: { url: string }) {
  const components = useComponentsContext()!
  const { t } = useTranslation()
  return (
    <components.LinkToolbar.Button
      className="bn-button"
      label={t('editor.menus.link.open')}
      mainTooltip={t('editor.menus.link.open')}
      icon={<ExternalLink size={16} />}
      onClick={() => openLink(url)}
    />
  )
}

function CopyButton({ url }: { url: string }) {
  const components = useComponentsContext()!
  const { t } = useTranslation()
  return (
    <components.LinkToolbar.Button
      className="bn-button"
      label={t('editor.menus.link.copy')}
      mainTooltip={t('editor.menus.link.copy')}
      icon={<Copy size={16} />}
      onClick={() =>
        void copyText(shareableUrl(url)).then(
          () => notifications.show({ message: t('editor.menus.link.copied'), autoClose: 2000 }),
          (error: unknown) => console.error('Copying the link failed', error),
        )
      }
    />
  )
}

function TwigpageLinkToolbar(props: LinkToolbarProps) {
  return (
    <LinkToolbar {...props}>
      <EditLinkButton
        url={props.url}
        text={props.text}
        range={props.range}
        setToolbarOpen={props.setToolbarOpen}
        setToolbarPositionFrozen={props.setToolbarPositionFrozen}
      />
      <OpenButton url={props.url} />
      <CopyButton url={props.url} />
      <DeleteLinkButton range={props.range} setToolbarOpen={props.setToolbarOpen} />
    </LinkToolbar>
  )
}

export function TwigpageLinkToolbarController() {
  return <LinkToolbarController linkToolbar={TwigpageLinkToolbar} />
}
