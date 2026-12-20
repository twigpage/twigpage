import { z } from 'zod'
import { Id, Timestamp, UserRef } from './common.ts'

export const LOCALES = ['en', 'de'] as const
export const Locale = z.enum(LOCALES)
export type Locale = z.infer<typeof Locale>

/** Public facts about the installation, readable without sign-in. */
export const InstanceInfo = z.object({
  name: z.string(),
  logoUrl: z.string().nullable(),
  accentColor: z.string().nullable(),
  signInLabel: z.string(),
  defaultLocale: Locale,
  schemaVersion: z.number().int(),
  version: z.string(),
  maxUploadBytes: z.number().int(),
  /** Where the source code of the running version is offered, as the licence asks. */
  sourceUrl: z.string(),
})
export type InstanceInfo = z.infer<typeof InstanceInfo>

export const NotificationKind = z.enum([
  'mention',
  'comment',
  'reply',
  'assigned',
  'verification_due',
  'page_changed',
  'publish_failed',
  'publish_emptied',
])
export type NotificationKind = z.infer<typeof NotificationKind>

export const UserSettings = z.object({
  locale: Locale.nullable().default(null),
  theme: z.enum(['system', 'light', 'dark']).default('system'),
  /** Notification kinds that are also sent by email. */
  email: z.array(NotificationKind).default(['mention', 'reply', 'assigned', 'verification_due']),
})
export type UserSettings = z.infer<typeof UserSettings>

export const Me = z.object({
  user: UserRef,
  email: z.string().nullable(),
  isAdmin: z.boolean(),
  settings: UserSettings,
  /** Send back as header `x-csrf-token` on every changing request that uses the session cookie. */
  csrfToken: z.string(),
})
export type Me = z.infer<typeof Me>
/** Only the settings that are given change. No defaults here: they would overwrite the stored values. */
export const UpdateMe = z.object({
  settings: z.object({
    locale: UserSettings.shape.locale.unwrap().optional(),
    theme: UserSettings.shape.theme.unwrap().optional(),
    email: UserSettings.shape.email.unwrap().max(100).optional(),
  }),
})

export const TokenScope = z.enum(['read', 'write'])
export type TokenScope = z.infer<typeof TokenScope>
export const ApiToken = z.object({
  id: Id,
  name: z.string(),
  prefix: z.string(),
  scope: TokenScope,
  createdAt: Timestamp,
  expiresAt: Timestamp,
  lastUsedAt: Timestamp.nullable(),
})
export type ApiToken = z.infer<typeof ApiToken>
export const CreateToken = z.object({
  name: z.string().trim().min(1).max(100),
  scope: TokenScope,
  expiresInDays: z.number().int().min(1).max(730),
})
/** `token` is shown once and never again. */
export const CreatedToken = ApiToken.extend({ token: z.string() })
export type CreatedToken = z.infer<typeof CreatedToken>

/** Codes in `/sign-in?error=<code>` after a failed sign-in. The web app explains each in plain words. */
export const SIGN_IN_ERRORS = [
  /** The sign-in provider could not be reached. */
  'provider_unavailable',
  /** The sign-in took too long, was started in another browser or was already used. */
  'login_expired',
  /** The provider refused or the person cancelled. */
  'provider_denied',
  /** An administrator has disabled the account. */
  'account_disabled',
  /** The provider's answer could not be checked. Details are in the server log. */
  'sign_in_failed',
  /** More sign-ins from one address than the server allows in a minute. */
  'too_many_sign_ins',
] as const
export const SignInError = z.enum(SIGN_IN_ERRORS)
export type SignInError = z.infer<typeof SignInError>

/** Answer of `POST /auth/logout`. With `redirectUrl` the browser goes on to sign out at the provider as well. */
export const LogoutResult = z.object({ redirectUrl: z.string().nullable() })
export type LogoutResult = z.infer<typeof LogoutResult>

/** People pickers: `GET /users?query=` or `?ids=a,b`. The email is only filled in for administrators. */
export const UserQuery = z.object({
  query: z.string().trim().max(200).optional(),
  /**
   * Everybody with exactly this name, also people whose account is disabled: rows still name them, and a filter must be
   * able to find these rows.
   */
  name: z.string().trim().min(1).max(200).optional(),
  /** Comma-separated ids, for showing names of people already picked. */
  ids: z.string().max(10_000).optional(),
})
export const PickerUser = UserRef.extend({ email: z.string().nullable() })
export type PickerUser = z.infer<typeof PickerUser>
export const GroupQuery = z.object({ query: z.string().trim().max(200).optional() })
export const PickerGroup = z.object({ id: Id, name: z.string(), memberCount: z.number().int() })
export type PickerGroup = z.infer<typeof PickerGroup>
