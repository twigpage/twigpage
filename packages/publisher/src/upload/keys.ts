import ssh2 from 'ssh2'
import { keyFingerprint } from './sftp.ts'

// ssh2 is a CommonJS package: its named exports are only reachable through the default export.
const { utils } = ssh2

export interface SshKeyPair {
  /** OpenSSH private key (`-----BEGIN OPENSSH PRIVATE KEY-----`). */
  privateKey: string
  /** One line for `authorized_keys`: `ssh-ed25519 AAAA… comment`. */
  publicKey: string
  /** `SHA256:…` of the public key. */
  fingerprint: string
}

/** A new ed25519 key pair for uploading a site. */
export function generateSshKeyPair(comment = 'twigpage-publisher'): SshKeyPair {
  const pair = utils.generateKeyPairSync('ed25519', { comment })
  return { privateKey: pair.private, publicKey: pair.public, fingerprint: publicKeyFingerprint(pair.public) }
}

/** Fingerprint of a public key line (`type base64 [comment]`). */
export function publicKeyFingerprint(publicKey: string): string {
  const blob = publicKey.trim().split(/\s+/)[1]
  if (!blob) throw new Error('Not an SSH public key.')
  return keyFingerprint(Buffer.from(blob, 'base64'))
}

/** The public key line of an OpenSSH private key. */
export function publicKeyOf(privateKey: string, comment = 'twigpage-publisher'): string {
  const parsed = utils.parseKey(privateKey)
  if (parsed instanceof Error) throw new Error(`Not a usable private key: ${parsed.message}`)
  const key = Array.isArray(parsed) ? parsed[0] : parsed
  if (!key) throw new Error('Not a usable private key.')
  return `${key.type} ${key.getPublicSSH().toString('base64')} ${comment}`
}
