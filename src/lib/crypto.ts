import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { env } from '../config/env'

let keyCache: Buffer | null = null

/**
 * Kunci AES-256-GCM untuk rahasia di DB (mis. API key AI).
 *
 * Mengganti AI_ENCRYPTION_KEY (atau JWT_SECRET kalau memakai turunan) membuat
 * rahasia lama tidak bisa dibuka — hub-admin cukup isi ulang lewat panel.
 */
function key(): Buffer {
  if (keyCache) return keyCache
  if (env.AI_ENCRYPTION_KEY && env.AI_ENCRYPTION_KEY.length >= 32) {
    keyCache = createHash('sha256').update(env.AI_ENCRYPTION_KEY).digest()
  } else {
    console.warn(
      '[crypto] AI_ENCRYPTION_KEY belum diatur — memakai kunci turunan JWT_SECRET. ' +
        'Atur AI_ENCRYPTION_KEY di production.',
    )
    keyCache = createHash('sha256').update(`ai-settings:${env.JWT_SECRET}`).digest()
  }
  return keyCache
}

/** Format: v1.<iv>.<tag>.<cipher> (base64url). */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(), iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`
}

export function decryptSecret(payload: string): string {
  const [version, ivB64, tagB64, dataB64] = payload.split('.')
  if (version !== 'v1' || !ivB64 || !tagB64 || !dataB64) {
    throw new Error('Format rahasia tidak dikenal')
  }
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'))
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]).toString('utf8')
}
