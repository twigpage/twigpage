declare const __TWIGPAGE_VERSION__: string | undefined
/** Set by the build; `development` when the server runs from source. */
export const VERSION = typeof __TWIGPAGE_VERSION__ === 'string' ? __TWIGPAGE_VERSION__ : 'development'
