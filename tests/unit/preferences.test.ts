import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const userData = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({ app: { getPath: () => userData.path } }))

let file: string
let loadPreferences: typeof import('../../src/main/preferences').loadPreferences
let savePreferences: typeof import('../../src/main/preferences').savePreferences

beforeEach(async () => {
  userData.path = mkdtempSync(join(tmpdir(), 'ambora-preferences-'))
  file = join(userData.path, 'ambora-data', 'preferences.json')
  vi.resetModules()
  ;({ loadPreferences, savePreferences } = await import('../../src/main/preferences'))
})

afterEach(() => {
  rmSync(userData.path, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function store(content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

describe('preferences', () => {
  it('uses the defaults, and writes nothing, until something is chosen', () => {
    expect(loadPreferences()).toEqual({ language: 'en' })
    expect(() => readFileSync(file)).toThrow()
  })

  it('keeps a choice for the next launch', () => {
    expect(savePreferences({ language: 'es' })).toEqual({ language: 'es' })
    expect(loadPreferences()).toEqual({ language: 'es' })
  })

  it('falls back to the default for a language it does not have', () => {
    store('{"language":"xx"}')
    expect(loadPreferences()).toEqual({ language: 'en' })
  })

  it('ignores an invalid patch', () => {
    savePreferences({ language: 'it' })
    expect(savePreferences({ language: 42 })).toEqual({ language: 'it' })
    expect(savePreferences(null)).toEqual({ language: 'it' })
  })

  it('recovers from a corrupt file', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    store('{"language":')
    expect(loadPreferences()).toEqual({ language: 'en' })
    savePreferences({ language: 'es' })
    expect(loadPreferences()).toEqual({ language: 'es' })
  })

  it('keeps settings written by a newer version', () => {
    store('{"theme":"light"}')
    savePreferences({ language: 'es' })
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ theme: 'light', language: 'es' })
  })
})
