import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'

const { userData } = vi.hoisted(() => ({ userData: { path: '' } }))

vi.mock('electron', () => ({
  app: { getAppPath: () => '/tmp/ambora-test', getPath: () => userData.path },
  BrowserWindow: class {},
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: true } }))

import { isAllowedHost, isAllowedOrigin, loadRemoteKey } from '../../src/main/remoteAccess'
import {
  getRemoteKey,
  renewKey,
  setMainWindow,
  startServer,
  stopServer,
  updateCachedState,
} from '../../src/main/server'
import { REMOTE_KEY_REJECTED } from '../../src/shared/remoteClose'

const send = vi.fn()
let port = 0

function open(key: string | null, headers: Record<string, string> = {}): WebSocket {
  const query = key === null ? '' : `?key=${key}`
  const ws = new WebSocket(`ws://127.0.0.1:${port}/${query}`, { headers })
  ws.on('error', () => undefined)
  return ws
}

const closed = (ws: WebSocket): Promise<number> =>
  new Promise((resolve) => ws.on('close', (code) => resolve(code)))
const firstMessage = (ws: WebSocket): Promise<string> =>
  new Promise((resolve) => ws.on('message', (raw) => resolve(raw.toString())))

beforeAll(async () => {
  userData.path = mkdtempSync(join(tmpdir(), 'ambora-remote-'))
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  setMainWindow({ isDestroyed: () => false, webContents: { send } } as never)
  updateCachedState({ campaigns: [], activeCampaignId: null } as never)
  port = await startServer()
})

afterAll(() => {
  stopServer()
  rmSync(userData.path, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('remote key', () => {
  it('survives a restart and replaces a damaged file', () => {
    const file = join(userData.path, 'key')
    const key = loadRemoteKey(file)
    expect(loadRemoteKey(file)).toBe(key)

    writeFileSync(file, 'nope')
    const replaced = loadRemoteKey(file)
    expect(replaced).toMatch(/^[a-z0-9]{10}$/)
    expect(readFileSync(file, 'utf-8')).toBe(replaced)
  })

  it('sends state to a phone with the key', async () => {
    const ws = open(getRemoteKey())
    expect(JSON.parse(await firstMessage(ws)).type).toBe('full-state')
    ws.close()
  })

  it('gives nothing to a phone without the right key, and ignores its commands', async () => {
    send.mockClear()
    for (const key of [null, '', 'wrongwrong']) {
      const ws = open(key)
      const received = vi.fn()
      ws.on('message', received)
      ws.on('open', () => ws.send(JSON.stringify({ type: 'skip-track' })))
      expect(await closed(ws)).toBe(REMOTE_KEY_REJECTED)
      expect(received).not.toHaveBeenCalled()
    }
    expect(send).not.toHaveBeenCalledWith('remote:command', expect.anything())
  })

  it('disconnects paired phones when the key is renewed', async () => {
    const old = getRemoteKey()
    const ws = open(old)
    await firstMessage(ws)
    const closing = closed(ws)
    expect(renewKey()).not.toBe(old)
    expect(await closing).toBe(REMOTE_KEY_REJECTED)
    expect(await closed(open(old))).toBe(REMOTE_KEY_REJECTED)
  })
})

describe('remote server', () => {
  it('survives an oversized message', async () => {
    const ws = open(getRemoteKey())
    await firstMessage(ws)
    ws.send('x'.repeat(70 * 1024))
    expect(await closed(ws)).toBe(1009)

    const next = open(getRemoteKey())
    expect(JSON.parse(await firstMessage(next)).type).toBe('full-state')
    next.close()
  })

  it('refuses a WebSocket opened by another website, even with the key', async () => {
    const ws = open(getRemoteKey(), { Origin: 'http://example.com' })
    const opened = vi.fn()
    ws.on('open', opened)
    expect(await closed(ws)).toBe(1006)
    expect(opened).not.toHaveBeenCalled()
  })

  it('refuses a page request for a public host name', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request({ host: '127.0.0.1', port, headers: { Host: 'example.com' } }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
        .on('error', reject)
        .end()
    })
    expect(status).toBe(403)
  })
})

describe('host and origin rules', () => {
  it.each(['192.168.1.20:3000', 'localhost:3000', 'gm-laptop.local:3000', '[::1]:3000'])(
    'allows %s',
    (host) => {
      expect(isAllowedHost(host)).toBe(true)
      expect(isAllowedOrigin(`http://${host}`, host)).toBe(true)
    },
  )

  it.each([undefined, '', 'example.com', '192.168.1.20.example.com', 'local', "a'; x"])(
    'refuses %s',
    (host) => expect(isAllowedHost(host)).toBe(false),
  )
})
