import { create } from 'zustand'
import { DEFAULT_PREFERENCES, type Preferences } from '../../../shared/preferences'
import { applyLanguage } from '@/lib/i18n'

interface PreferencesStore extends Preferences {
  loadPreferences: () => Promise<void>
  /** Applies at once; rejects if the choice could not be saved for next time. */
  updatePreferences: (patch: Partial<Preferences>) => Promise<void>
}

export const usePreferencesStore = create<PreferencesStore>((set) => ({
  ...DEFAULT_PREFERENCES,
  loadPreferences: async () => {
    const preferences = await window.api.getPreferences()
    applyLanguage(preferences.language)
    set(preferences)
  },
  updatePreferences: async (patch) => {
    if (patch.language) applyLanguage(patch.language)
    set(patch)
    await window.api.savePreferences(patch)
  },
}))
