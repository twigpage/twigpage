import { useLocation } from 'react-router'
import { pageIdOfPath, placeOf } from '../lib/page-url.ts'

/** Id of the page in the address, also for parts outside the page route such as the sidebar. */
export const useCurrentPageId = (): string | null => pageIdOfPath(useLocation().pathname)

/** The same at this moment, for answers that come late. */
export const currentPageId = (): string | null => pageIdOfPath(window.location.pathname)

/** Where the person is, which stays the same when only the title in the address changes. */
export const usePlace = (): string => placeOf(useLocation().pathname)
