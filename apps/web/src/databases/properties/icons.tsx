import type { PropertyType } from '@twigpage/schema/api'
import {
  ArrowUpRight,
  AtSign,
  Calendar,
  CheckSquare,
  CircleDot,
  Clock,
  Hash,
  Link,
  List,
  ListChecks,
  Loader,
  type LucideIcon,
  Paperclip,
  Phone,
  Sigma,
  Text,
  Type,
  User,
  UserCheck,
  Users,
} from 'lucide-react'

const ICONS: Record<PropertyType | 'title', LucideIcon> = {
  title: Type,
  text: Text,
  number: Hash,
  select: CircleDot,
  multi_select: List,
  status: Loader,
  date: Calendar,
  person: Users,
  checkbox: CheckSquare,
  url: Link,
  email: AtSign,
  phone: Phone,
  files: Paperclip,
  relation: ArrowUpRight,
  rollup: Sigma,
  unique_id: ListChecks,
  created_time: Clock,
  created_by: User,
  edited_time: Clock,
  edited_by: UserCheck,
}

export function PropertyIcon({ type, size = 15 }: { type: PropertyType | 'title'; size?: number }) {
  const Icon = ICONS[type]
  return <Icon size={size} strokeWidth={1.75} className="tp-prop-icon" aria-hidden />
}

/** Types offered when adding a property, in a sensible order. */
export const CREATABLE_TYPES: PropertyType[] = [
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'person',
  'checkbox',
  'url',
  'email',
  'phone',
  'files',
  'relation',
  'rollup',
  'unique_id',
  'created_time',
  'created_by',
  'edited_time',
  'edited_by',
]
