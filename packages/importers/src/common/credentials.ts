/**
 * Finds text that looks like a credential. Imported pages often hold pasted keys and passwords; the report names the
 * page and the kind so that somebody can clean up, but never the value itself.
 */

interface Detector {
  kind: string
  pattern: RegExp
  /** Extra check on the match, to keep false alarms low. */
  accept?: (match: RegExpExecArray) => boolean
}

/** Values that stand for a password instead of being one. */
const PLACEHOLDER = /^(?:[<[{$%]|x+$|\*+$|\.+$|-+$|\?+$|…|changeme$|example$|password$|secret$|none$|null$|n\/a$)/i

const DETECTORS: Detector[] = [
  { kind: 'private key', pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: 'cloud access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    kind: 'code hosting token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,}|glpat-[A-Za-z0-9_-]{20,})/,
  },
  { kind: 'chat token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: 'payment key', pattern: /\b[rs]k_live_[A-Za-z0-9]{16,}/ },
  { kind: 'cloud API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'AI service key', pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/ },
  { kind: 'integration secret', pattern: /\b(?:secret|ntn)_[A-Za-z0-9]{40,}/ },
  { kind: 'signed token', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  {
    kind: 'password in address',
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]+)@[^\s/]+/i,
    accept: (m) => !PLACEHOLDER.test(m[1] ?? ''),
  },
  {
    kind: 'password',
    pattern: /\b(?:password|passwort|passwd|pwd|kennwort|passphrase|pin)\b\s*[:=]\s*["'`]?([^\s"'`]{4,})/i,
    accept: (m) => !PLACEHOLDER.test(m[1] ?? ''),
  },
  {
    kind: 'secret or token',
    pattern:
      /\b(?:api[_ -]?key|api[_ -]?secret|client[_ -]?secret|secret[_ -]?key|access[_ -]?token|auth[_ -]?token|bearer|token)\b\s*[:=]?\s*["'`]?([A-Za-z0-9_\-+/=.]{16,})/i,
    accept: (m) => !PLACEHOLDER.test(m[1] ?? '') && /\d/.test(m[1] ?? '') && /[A-Za-z]/.test(m[1] ?? ''),
  },
]

/** Kinds of suspected credentials in the text, each once, in a fixed order. */
export function findCredentials(text: string): string[] {
  const kinds: string[] = []
  for (const detector of DETECTORS) {
    const pattern = new RegExp(detector.pattern.source, `${detector.pattern.flags.replace('g', '')}g`)
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      if (!detector.accept || detector.accept(match)) {
        kinds.push(detector.kind)
        break
      }
    }
  }
  return kinds
}
