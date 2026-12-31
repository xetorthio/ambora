import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { DEFAULT_PREFERENCES, type Language } from '../../../shared/preferences'
import en from '../../../../remote/locales/en/desktop.json'
import es from '../../../../remote/locales/es/desktop.json'
import it from '../../../../remote/locales/it/desktop.json'

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'desktop'
    resources: { desktop: typeof en }
  }
}

const resources: Record<Language, { desktop: object }> = {
  en: { desktop: en },
  es: { desktop: es },
  it: { desktop: it },
}

void i18n.use(initReactI18next).init({
  resources,
  lng: DEFAULT_PREFERENCES.language,
  fallbackLng: 'en',
  defaultNS: 'desktop',
  // The catalogs are bundled, so nothing has to wait for them.
  initAsync: false,
  // React already escapes what it renders.
  interpolation: { escapeValue: false },
})

export function applyLanguage(language: Language): void {
  void i18n.changeLanguage(language)
  document.documentElement.lang = language
}

export default i18n
