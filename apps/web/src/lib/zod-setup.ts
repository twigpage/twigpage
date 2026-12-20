import { config } from 'zod'

// Validate without compiled functions. Zod would otherwise try `new Function` once to see whether it may; the app's
// Content Security Policy forbids that, and the browser reports the attempt as a violation although zod copes.
config({ jitless: true })
