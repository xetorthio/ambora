import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({ app: {}, BrowserWindow: class {} }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

import { startDesktopServer, stopServer } from '../../src/main/server'

const others: Server[] = []
const root = mkdtempSync(join(tmpdir(), 'ambora-desktop-'))
writeFileSync(join(root, 'index.html'), 'ambora page')

function get(url: string, headers: Record<string, string> = {}): Promise<[number, string]> {
  return new Promise((resolve, reject) => {
    request(url, { headers }, (res) => {
      let body = ''
      res.on('data', (chunk) => (body += chunk))
      res.on('end', () => resolve([res.statusCode ?? 0, body]))
    })
      .on('error', reject)
      .end()
  })
}

afterEach(async () => {
  stopServer()
  await Promise.all(
    others.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('desktop server', () => {
  it('serves the window from an exact loopback address', async () => {
    const url = await startDesktopServer(root)
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/desktop\/$/)
    expect(await get(url)).toEqual([200, 'ambora page'])
  })

  it('never hands the window an address another program already answers', async () => {
    const first = new URL(await startDesktopServer(root))
    stopServer()
    const other = createServer((_, res) => res.end('someone else'))
    others.push(other)
    await new Promise<void>((resolve) => other.listen(Number(first.port), '127.0.0.1', resolve))

    const url = await startDesktopServer(root)
    expect(new URL(url).port).not.toBe(first.port)
    expect(await get(url)).toEqual([200, 'ambora page'])
  })

  it('refuses requests addressed to another host', async () => {
    const url = await startDesktopServer(root)
    const { port } = new URL(url)
    expect((await get(url, { Host: `localhost:${port}` }))[0]).toBe(403)
    expect((await get(url, { Host: 'example.com' }))[0]).toBe(403)
  })
})
