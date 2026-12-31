/**
 * Values of database properties: reading what people type or paste, checking what is stored, and the kind of each
 * property type with its filter operators and the values those take. The server decides what is stored; the browser uses the same code to show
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
export { type DateRange, isDayValue, RELATIVE_DAYS, rangeOf, resolveDay, todayIn } from './days.ts'
export { idProblem, isUuid, leftovers, missingValue, valueProblem } from './filters.ts'
export { DATE_ALIASES, GROUP_OPERATORS, type Kind, kindOf, OPERATORS, operatorsOf, ROLLUP_KIND } from './kinds.ts'
export {
  cut,
  MAX_EMAIL,
  MAX_OPTION_NAME,
  MAX_PHONE,
  MAX_URL,
  optionNamed,
  parseBoolean,
  parseNumber,
  parseUrl,
  validEmail,
  validPhone,
  validUrl,
} from './text.ts'
