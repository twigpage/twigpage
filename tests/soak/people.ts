/**
 * The people of the soak test. The key is what the test works with; the name is what the sign-in provider shows. With
 * another provider, sign them in through an own module (SOAK_SIGN_IN), and the test takes the names from the app.
 */
export const PEOPLE = {
  admin: { name: 'Ada Admin', groups: ['twigpage-admins'], does: 'sets everything up, restores, withdraws access' },
  writer: { name: 'Ben Writer', groups: [], does: 'types, formats, splits and joins blocks, edits tables' },
  offline: { name: 'Cora Commuter', groups: [], does: 'types, also without a network' },
  reloader: { name: 'Dina Reloader', groups: [], does: 'types and reloads the page often' },
  tabs: { name: 'Emil Twotabs', groups: [], does: 'has the same page open in two tabs' },
  reader: { name: 'Finn Reader', groups: [], does: 'may only read, and tries to write' },
  leaver: { name: 'Gwen Leaver', groups: [], does: 'loses access to a page while typing in it' },
  closer: { name: 'Hugo Closer', groups: [], does: 'closes the tab as soon as it says "Saved"' },
} as const

export type PersonKey = keyof typeof PEOPLE
/** Computers with a wrong clock: how far it is off, in ms. */
export const CLOCKS: Partial<Record<PersonKey, number>> = { tabs: 2 * 86_400_000, reloader: -3_600_000 }
export const PERSON_KEYS = Object.keys(PEOPLE) as PersonKey[]
