import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { LANGUAGES } from '../../src/shared/preferences'

const REMOTE = join(__dirname, '../../remote')
const source = readFileSync(join(REMOTE, 'i18n.js'), 'utf-8')

interface RemoteI18n {
  t: (key: string, params?: Record<string, unknown>) => string
  setLanguage: (code: unknown) => Promise<void>
  start: (listener: () => void) => Promise<void>
}

function setup({ stored, broken = [] }: { stored?: string; broken?: string[] } = {}): {
  i18n: RemoteI18n
  html: { lang: string }
  storage: Map<string, string>
  broken: string[]
} {
  const html = { lang: 'en' }
  const storage = new Map(stored ? [['ambora.language', stored]] : [])
  const window: { AmboraI18n?: RemoteI18n } = {}
  runInNewContext(source, {
    window,
    document: { documentElement: html, querySelectorAll: () => [] },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    fetch: async (url: string) => {
      if (broken.some((code) => url.includes(`/${code}/`))) return { ok: false, status: 404 }
      const content = readFileSync(join(REMOTE, url), 'utf-8')
      return { ok: true, json: async () => JSON.parse(content) }
    },
    setTimeout,
    console: { warn: () => {} },
  })
  return { i18n: window.AmboraI18n!, html, storage, broken }
}

describe('phone remote translations', () => {
  it('starts in English and follows the desktop', async () => {
    const { i18n, html, storage } = setup()
    const onChange = vi.fn()
    await i18n.start(onChange)
    expect(i18n.t('connection.disconnected')).toBe('Disconnected')

    await i18n.setLanguage('es')
    expect(i18n.t('connection.disconnected')).toBe('Desconectado')
    expect(html.lang).toBe('es')
    expect(storage.get('ambora.language')).toBe('es')
    expect(onChange).toHaveBeenCalledTimes(2)

    await i18n.setLanguage('es')
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('starts in the last language the desktop sent', async () => {
    const { i18n } = setup({ stored: 'it' })
    await i18n.start(() => {})
    expect(i18n.t('connection.disconnected')).toBe('Disconnesso')
  })

  it.each(LANGUAGES.map(({ code }) => code))('has a catalog for %s', async (code) => {
    const { i18n, html } = setup()
    await i18n.start(() => {})
    await i18n.setLanguage(code)
    expect(html.lang).toBe(code)
  })

  it('picks the plural form and fills in the count', async () => {
    const { i18n } = setup({ stored: 'es' })
    await i18n.start(() => {})
    expect(i18n.t('soundboard.open', { count: 1 })).toBe('Abrir efectos de sonido, 1 sonido')
    expect(i18n.t('soundboard.open', { count: 3 })).toBe('Abrir efectos de sonido, 3 sonidos')
    // Spanish has a separate form for millions; the catalogs may leave it out.
    expect(i18n.t('soundboard.open', { count: 1000000 })).toContain('1000000 sonidos')
  })

  it('keeps its language when a catalog fails to load, and can retry', async () => {
    const { i18n, broken } = setup({ broken: ['es'] })
    await i18n.start(() => {})
    await i18n.setLanguage('es')
    expect(i18n.t('connection.disconnected')).toBe('Disconnected')

    broken.length = 0
    await i18n.setLanguage('es')
    expect(i18n.t('connection.disconnected')).toBe('Desconectado')
  })

  it('ignores a language it does not know and shows a missing key as is', async () => {
    const { i18n } = setup()
    await i18n.start(() => {})
    await i18n.setLanguage('xx')
    await i18n.setLanguage(undefined)
    expect(i18n.t('connection.disconnected')).toBe('Disconnected')
    expect(i18n.t('no.such.key')).toBe('no.such.key')
  })

  it('lets the newest choice win when two arrive together', async () => {
    const { i18n, html } = setup()
    await i18n.start(() => {})
    await Promise.all([i18n.setLanguage('es'), i18n.setLanguage('it')])
    expect(html.lang).toBe('it')
  })
})
