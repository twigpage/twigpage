import { Bot, FileClock, Globe, Import, LayoutGrid, Users, UsersRound, Webhook } from 'lucide-react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useParams } from 'react-router'
import { useCurrentUser } from '../app/current-user.ts'
import { NoAccessPage, NotFoundPage } from '../app/StatusPages.tsx'
import { SectionLayout } from '../shell/SectionLayout.tsx'
import { AuditLog } from './AuditLog.tsx'
import { Groups } from './Groups.tsx'
import { Imports } from './Imports.tsx'
import { Publishing } from './Publishing.tsx'
import { ServiceAccounts } from './ServiceAccounts.tsx'
import { Spaces } from './Spaces.tsx'
import { UsersPanel } from './Users.tsx'
import { Webhooks } from './Webhooks.tsx'

const SECTIONS = [
  { path: 'users', key: 'admin.users', icon: Users, Panel: UsersPanel },
  { path: 'groups', key: 'admin.groups', icon: UsersRound, Panel: Groups },
  { path: 'service-accounts', key: 'admin.serviceAccounts', icon: Bot, Panel: ServiceAccounts },
  { path: 'spaces', key: 'admin.spaces', icon: LayoutGrid, Panel: Spaces },
  { path: 'webhooks', key: 'admin.webhooks', icon: Webhook, Panel: Webhooks },
  { path: 'publishing', key: 'admin.publishing', icon: Globe, Panel: Publishing },
  { path: 'imports', key: 'admin.imports', icon: Import, Panel: Imports },
  { path: 'audit', key: 'admin.audit', icon: FileClock, Panel: AuditLog },
] as const

export default function AdminPage() {
  const { t } = useTranslation()
  const me = useCurrentUser()
  const section = useParams()['*'] ?? ''
  useEffect(() => {
    document.title = t('admin.title')
  }, [t])
  if (!me.isAdmin) return <NoAccessPage text={t('admin.onlyAdmins')} />
  if (!section) return <Navigate to="/admin/users" replace />
  const current = SECTIONS.find((s) => s.path === section)
  if (!current) return <NotFoundPage />
  const Panel = current.Panel
  return (
    <SectionLayout
      title={t('admin.title')}
      base="/admin"
      current={t(current.key)}
      sections={SECTIONS.map((s) => ({ path: s.path, label: t(s.key), icon: s.icon }))}
    >
      <Panel />
    </SectionLayout>
  )
}
