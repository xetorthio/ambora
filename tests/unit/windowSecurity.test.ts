import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (...args: unknown[]) => unknown

const { handlers, listeners, openExternal } = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  listeners: new Map<string, Handler>(),
  openExternal: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
    on: (channel: string, listener: Handler) => listeners.set(channel, listener),
  },
  shell: { openExternal },
}))

import {
  handleTrusted,
  isAppFrame,
  isAppUrl,
  onTrusted,
  openExternalSafely,
  restrictNavigation,
  restrictPermissions,
  setAppUrl,
} from '../../src/main/windowSecurity'

const APP = 'http://127.0.0.1:3000/desktop/'

function ipcEvent(url: string, parent: unknown = null): unknown {
  return { senderFrame: { url, parent }, sender: { isDestroyed: () => false, getURL: () => url } }
}

beforeEach(() => {
  setAppUrl(APP)
  openExternal.mockClear()
})

describe('window security', () => {
  it('recognises only the desktop page as the app', () => {
    expect(isAppUrl(`${APP}#x`)).toBe(true)
    expect(isAppUrl('http://127.0.0.1:3000/')).toBe(false)
    expect(isAppUrl('http://127.0.0.1:3001/desktop/')).toBe(false)
    expect(isAppUrl('https://example.com/desktop/')).toBe(false)
    expect(isAppUrl('not a url')).toBe(false)
  })

  it('tells its own page from a frame inside it', () => {
    const frame = (url: string, parent: unknown = null): Parameters<typeof isAppFrame>[0] =>
      ({ url, parent }) as unknown as Parameters<typeof isAppFrame>[0]
    expect(isAppFrame(frame(APP))).toBe(true)
    expect(isAppFrame(frame(APP, {}))).toBe(false)
    expect(isAppFrame(frame('https://www.youtube.com/embed/x'))).toBe(false)
    expect(isAppFrame(null)).toBe(false)
  })

  it('grants only the capture that levels YouTube, and only to its own page', () => {
    let request: Handler = () => undefined
    let check: Handler = () => undefined
    const session = {
      setPermissionRequestHandler: (handler: Handler) => (request = handler),
      setPermissionCheckHandler: (handler: Handler) => (check = handler),
    } as unknown as Parameters<typeof restrictPermissions>[0]
    const ask = (permission: string, requestingUrl = APP, isMainFrame = true): unknown => {
      const callback = vi.fn()
      request(null, permission, callback, { requestingUrl, isMainFrame })
      return callback.mock.calls[0][0]
    }

    restrictPermissions(session, true)
    expect(ask('display-capture')).toBe(true)
    expect(ask('media')).toBe(false)
    expect(ask('display-capture', 'https://www.youtube.com/embed/x', false)).toBe(false)
    expect(check()).toBe(false)

    restrictPermissions(session, false)
    expect(ask('display-capture')).toBe(false)
  })

  it('opens https links only', () => {
    openExternalSafely('https://example.com/')
    for (const url of ['http://example.com', 'file:///etc', 'smb://host/x', 'bad']) {
      openExternalSafely(url)
    }
    expect(openExternal.mock.calls).toEqual([['https://example.com/']])
  })

  it('blocks navigation away from the app', () => {
    const events = new Map<string, Handler>()
    restrictNavigation({
      webContents: {
        on: (name: string, fn: Handler) => events.set(name, fn),
        setWindowOpenHandler: vi.fn(),
      },
    } as never)
    const preventDefault = vi.fn()
    events.get('will-navigate')!({ url: APP, preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
    events.get('will-navigate')!({ url: 'https://example.com/', preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
  })

  it('answers IPC from the app page and refuses every other sender', () => {
    const run = vi.fn(() => 'ok')
    handleTrusted('h', run)
    onTrusted('o', run)

    expect(handlers.get('h')!(ipcEvent(APP), 1)).toBe('ok')
    listeners.get('o')!(ipcEvent(APP))
    expect(run).toHaveBeenCalledTimes(2)

    for (const event of [ipcEvent('https://example.com/'), ipcEvent(APP, {})]) {
      expect(() => handlers.get('h')!(event)).toThrow('Refused')
      listeners.get('o')!(event)
    }
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('keeps a save that arrives after its frame is gone', () => {
    const save = vi.fn()
    onTrusted('save', save)
    listeners.get('save')!({ ...(ipcEvent(APP) as object), senderFrame: null })
    expect(save).toHaveBeenCalledOnce()
  })
})
