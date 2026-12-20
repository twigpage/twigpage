/** The parts of the source API's objects that the importer reads. Unknown fields are kept as they are. */

export interface UserRef {
  object: 'user' | 'group'
  id: string
  name?: string | null
  type?: 'person' | 'bot'
  person?: { email?: string }
  avatar_url?: string | null
}

export interface Annotations {
  bold: boolean
  italic: boolean
  strikethrough: boolean
  underline: boolean
  code: boolean
  color: string
}

export interface DateValue {
  start: string
  end: string | null
  time_zone?: string | null
}

export interface RichText {
  type: 'text' | 'mention' | 'equation' | string
  plain_text: string
  href: string | null
  annotations?: Annotations
  text?: { content: string; link: { url: string } | null }
  equation?: { expression: string }
  mention?: Mention
}

export interface Mention {
  type: string
  user?: UserRef
  page?: { id: string }
  database?: { id: string }
  data_source?: { id: string }
  date?: DateValue
  link_preview?: { url: string }
  link_mention?: { href: string; title?: string }
  template_mention?: { type: string; [key: string]: unknown }
  custom_emoji?: { id: string; name: string; url: string }
  [key: string]: unknown
}

export type FileObject =
  | { type: 'file'; file: { url: string; expiry_time: string }; name?: string; caption?: RichText[] }
  | { type: 'external'; external: { url: string }; name?: string; caption?: RichText[] }
  | { type: 'file_upload'; file_upload: { id: string }; name?: string; caption?: RichText[] }

export type Icon =
  | { type: 'emoji'; emoji: string }
  | { type: 'custom_emoji'; custom_emoji: { id: string; name: string; url: string } }
  | { type: 'icon'; icon: { name: string; color?: string } }
  | { type: 'file'; file: { url: string; expiry_time: string } }
  | { type: 'external'; external: { url: string } }
  | { type: 'file_upload'; file_upload: { id: string } }

export type Parent =
  | { type: 'workspace'; workspace: true }
  | { type: 'page_id'; page_id: string }
  | { type: 'block_id'; block_id: string }
  | { type: 'database_id'; database_id: string }
  | { type: 'data_source_id'; data_source_id: string; database_id?: string }

export interface PropertyValueObject {
  id: string
  type: string
  [key: string]: unknown
}

export interface Page {
  object: 'page'
  id: string
  created_time: string
  last_edited_time: string
  created_by?: UserRef
  last_edited_by?: UserRef
  icon: Icon | null
  cover: FileObject | null
  parent: Parent
  in_trash?: boolean
  is_locked?: boolean
  properties: Record<string, PropertyValueObject>
  url: string
}

export interface Database {
  object: 'database'
  id: string
  title: RichText[]
  description?: RichText[]
  icon: Icon | null
  cover: FileObject | null
  parent: Parent
  is_inline: boolean
  in_trash?: boolean
  data_sources: { id: string; name: string }[]
  created_time: string
  last_edited_time: string
  created_by?: UserRef
  last_edited_by?: UserRef
  url?: string
}

export interface PropertySchema {
  id: string
  name: string
  type: string
  description?: string | null
  [key: string]: unknown
}

export interface DataSource {
  object: 'data_source'
  id: string
  title: RichText[]
  description?: RichText[]
  icon?: Icon | null
  parent: Parent
  database_parent?: Parent
  properties: Record<string, PropertySchema>
  created_time: string
  last_edited_time: string
  in_trash?: boolean
  url?: string
}

export interface Block {
  object: 'block'
  id: string
  type: string
  parent?: Parent
  has_children: boolean
  created_time?: string
  last_edited_time?: string
  in_trash?: boolean
  [key: string]: unknown
}

export interface List<T> {
  object: 'list'
  results: T[]
  next_cursor: string | null
  has_more: boolean
  type?: string
  request_status?: { type: 'complete' | 'incomplete'; incomplete_reason?: string }
  property_item?: { id: string; type: string; next_url?: string | null; [key: string]: unknown }
}

export interface Templates {
  templates: { id: string; name: string; is_default: boolean }[]
  has_more: boolean
  next_cursor: string | null
}
