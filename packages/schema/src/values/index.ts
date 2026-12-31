/**
 * Values of database properties: reading what people type or paste, checking what is stored, and the kind of each
 * property type with its filter operators. The server decides what is stored; the browser uses the same code to show
 * beforehand what that will be.
 */

export {
  compareDates,
  localDateTime,
  localInstant,
  localOffset,
  parseDate,
  type TimeZoneOfText,
  validDatePoint,
  validDay,
} from './dates.ts'
export { DATE_ALIASES, GROUP_OPERATORS, type Kind, kindOf, OPERATORS, operatorsOf, ROLLUP_KIND } from './kinds.ts'
export {
  MAX_EMAIL,
  MAX_PHONE,
  MAX_URL,
  parseBoolean,
  parseNumber,
  parseUrl,
  validEmail,
  validPhone,
  validUrl,
} from './text.ts'
