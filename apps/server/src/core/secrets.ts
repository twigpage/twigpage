import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** Encrypts secrets entered in the app (AES-256-GCM). `purpose` is bound to the value, so it cannot be swapped. */
export class SecretBox {
  readonly #key: Buffer
  constructor(masterKey: string) {
    this.#key = Buffer.from(masterKey, 'base64')
  }

  seal(plain: string, purpose: string): Buffer {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv).setAAD(Buffer.from(purpose))
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), body])
  }

  open(sealed: Buffer, purpose: string): string {
    if (sealed[0] !== 1) throw new Error('Unknown secret format')
    const decipher = createDecipheriv('aes-256-gcm', this.#key, sealed.subarray(1, 13)).setAAD(Buffer.from(purpose))
    decipher.setAuthTag(sealed.subarray(13, 29))
    return Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]).toString('utf8')
  }
}
