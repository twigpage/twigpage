import { CSV_LIMITS, CsvError } from '@twigpage/schema/csv'
import type { TFunction } from 'i18next'
import { errorKey } from '../../api/errors.ts'

/** What went wrong with an import, for people. */
export const csvMessage = (t: TFunction, error: unknown): string =>
  error instanceof CsvError ? t(`databases.import.refused.${error.problem}`, { ...CSV_LIMITS }) : t(errorKey(error))
