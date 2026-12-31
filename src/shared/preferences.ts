/** Languages Ambora has catalogs for, each named in its own language. */
export const LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
  { code: 'it', name: 'Italiano' },
] as const

export type Language = (typeof LANGUAGES)[number]['code']

/** App-wide settings, kept apart from campaign data. */
export interface Preferences {
  language: Language
}

export const DEFAULT_PREFERENCES: Preferences = {
  language: 'en',
}

export function isLanguage(value: unknown): value is Language {
  return LANGUAGES.some(({ code }) => code === value)
}

/** Keep the preferences this version understands and drop everything else. */
export function sanitizePreferences(value: unknown): Partial<Preferences> {
  if (typeof value !== 'object' || value === null) return {}
  const { language } = value as Record<string, unknown>
  return {
    ...(isLanguage(language) ? { language } : {}),
  }
}
