import { randomInt, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { dirname } from 'node:path'

/** Lowercase letters and digits without the pairs people misread (0/o, 1/l/i). */
const KEY_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
/** ~49 bits: short enough to type from the desktop, far too many to guess. */
const KEY_LENGTH = 10
const KEY_PATTERN = new RegExp(`^[${KEY_ALPHABET}]{${KEY_LENGTH}}$`)

export function generateRemoteKey(): string {
  return Array.from(
    { length: KEY_LENGTH },
    () => KEY_ALPHABET[randomInt(KEY_ALPHABET.length)],
  ).join('')
}

function writeRemoteKey(file: string, key: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, key, { encoding: 'utf-8', mode: 0o600 })
}

/** Replace the stored key, so every phone paired with the old one must scan again. */
export function renewRemoteKey(file: string): string {
  const key = generateRemoteKey()
  try {
    writeRemoteKey(file, key)
  } catch (error) {
    // Still usable for this run; phones will need to scan again next launch.
    console.error('[server] Could not save the remote key:', error)
  }
  return key
}

/** The key survives restarts, so a paired phone doesn't scan the QR every session. */
export function loadRemoteKey(file: string): string {
  try {
    if (existsSync(file)) {
      const stored = readFileSync(file, 'utf-8').trim()
      if (KEY_PATTERN.test(stored)) return stored
    }
  } catch (error) {
    console.error('[server] Could not read the remote key:', error)
  }
  return renewRemoteKey(file)
}

export function isRemoteKeyValid(candidate: string | null, key: string): boolean {
  if (!candidate) return false
  const a = Buffer.from(candidate)
  const b = Buffer.from(key)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function remoteKeyFromRequest(request: IncomingMessage): string | null {
  try {
    return new URL(request.url ?? '/', 'http://localhost').searchParams.get('key')
  } catch {
    return null
  }
}

/**
 * Accept only names a phone or this computer can legitimately use: IP
 * addresses, localhost, and mDNS `.local` names. A public domain pointed at a
 * local address is refused.
 */
export function isAllowedHost(host: string | undefined): boolean {
  if (!host) return false
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.exec(host)
  if (!match) return false
  const name = match[1].toLowerCase()
  if (name.startsWith('[')) return isIP(name.slice(1, -1)) === 6
  return name === 'localhost' || name.endsWith('.local') || isIP(name) === 4
}

/** Browsers always send Origin on a WebSocket; it must be the page we served. */
export function isAllowedOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined) return true
  return origin.toLowerCase() === `http://${host ?? ''}`.toLowerCase()
}
