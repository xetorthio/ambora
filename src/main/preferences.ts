import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_PREFERENCES, sanitizePreferences, type Preferences } from '../shared/preferences'
import { atomicWriteJson } from './data'

function preferencesFile(): string {
  return join(app.getPath('userData'), 'ambora-data', 'preferences.json')
}

function readStored(): Record<string, unknown> {
  const file = preferencesFile()
  try {
    if (!existsSync(file)) return {}
    const stored: unknown = JSON.parse(readFileSync(file, 'utf-8'))
    if (typeof stored === 'object' && stored !== null && !Array.isArray(stored)) {
      return stored as Record<string, unknown>
    }
  } catch (error) {
    console.error('[preferences] Could not read preferences.json:', error)
  }
  return {}
}

export function loadPreferences(): Preferences {
  return { ...DEFAULT_PREFERENCES, ...sanitizePreferences(readStored()) }
}

/**
 * Save the preferences in `patch` and resolve the full set.
 *
 * The file holds only what the user has chosen, so a default can change later
 * without overriding anyone. Keys from a newer version are left alone.
 */
export function savePreferences(patch: unknown): Preferences {
  const file = preferencesFile()
  const stored = { ...readStored(), ...sanitizePreferences(patch) }
  atomicWriteJson(file, `${file}.tmp`, null, stored)
  return { ...DEFAULT_PREFERENCES, ...sanitizePreferences(stored) }
}
