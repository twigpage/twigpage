import type { LucideIcon } from 'lucide-react'
import { type ReactNode, useRef } from 'react'
import { NavLink } from 'react-router'
import { useOpenInView } from '../lib/useOpenInView.ts'
import { TopBar } from './TopBar.tsx'

export interface SectionLink {
  path: string
  label: string
  icon: LucideIcon
}

/** Frame of settings and administration: a list of sections beside (on phones above) the open section. */
export function SectionLayout({
  title,
  base,
  sections,
  current,
  children,
}: {
  title: string
  base: string
  sections: SectionLink[]
  current: string | undefined
  children: ReactNode
}) {
  // On phones the sections are a row that scrolls: the open one must not be outside of it.
  const nav = useRef<HTMLElement>(null)
  useOpenInView(nav, '.active', current)
  return (
    <>
      <TopBar
        crumbs={[{ label: title, to: `${base}/${sections[0]?.path ?? ''}` }, ...(current ? [{ label: current }] : [])]}
      />
      <div className="tp-section-layout">
        <nav ref={nav} className="tp-section-nav" aria-label={title}>
          {sections.map(({ path, label, icon: Icon }) => (
            <NavLink key={path} to={`${base}/${path}`} className="tp-section-link">
              <Icon size={16} strokeWidth={1.75} />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>
        <div className="tp-section-panel">{children}</div>
      </div>
    </>
  )
}

export function PanelHeader({
  title,
  description,
  actions,
}: {
  title: string
  description?: string
  actions?: ReactNode
}) {
  return (
    <div className="tp-panel-title">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions}
    </div>
  )
}
