import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LANGUAGES } from '../../src/shared/preferences'

const LOCALES = join(__dirname, '../../remote/locales')

/** Every key with the placeholders its text uses. */
function shape(language: string, namespace: string): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  function walk(node: Record<string, unknown>, prefix: string): void {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix + key
      if (typeof value === 'string') {
        expect(value.trim(), `${language}/${namespace}: ${path}`).not.toBe('')
        result[path] = (value.match(/{{\w+}}/g) ?? []).sort()
      } else {
        walk(value as Record<string, unknown>, `${path}.`)
      }
    }
  }
  walk(JSON.parse(readFileSync(join(LOCALES, language, `${namespace}.json`), 'utf-8')), '')
  return result
}

describe('translation catalogs', () => {
  it('exist for exactly the languages Ambora offers', () => {
    expect(readdirSync(LOCALES).sort()).toEqual(LANGUAGES.map(({ code }) => code).sort())
  })

  it.each(LANGUAGES.map(({ code }) => code))('%s has the same keys as English', (code) => {
    for (const namespace of ['desktop', 'remote']) {
      expect(shape(code, namespace)).toEqual(shape('en', namespace))
    }
  })
})
