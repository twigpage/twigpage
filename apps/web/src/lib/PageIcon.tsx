import { parseFileRef } from '@twigpage/schema'
import type { PageKind } from '@twigpage/schema/api'
import { FileText, Table2 } from 'lucide-react'

/** Emoji, uploaded image (`tp-file:<id>`) or the default symbol for the kind of page. */
export function PageIcon({ icon, kind = 'page', size = 16 }: { icon: string | null; kind?: PageKind; size?: number }) {
  if (icon) {
    const fileId = parseFileRef(icon)
    if (fileId) return <img src={`/api/v1/files/${fileId}`} alt="" width={size} height={size} className="tp-icon-img" />
    return (
      // As wide as the default symbols, so titles below each other start at the same place.
      <span className="tp-emoji-icon" style={{ fontSize: size * 0.95, width: size }} aria-hidden>
        {icon}
      </span>
    )
  }
  const Icon = kind === 'database' ? Table2 : FileText
  return <Icon size={size} strokeWidth={1.75} className="tp-default-icon" aria-hidden />
}
