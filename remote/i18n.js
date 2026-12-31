// Translations for the phone remote. Reads the `remote` catalogs in locales/,
// which use i18next's JSON format, without depending on i18next.
window.AmboraI18n = (function () {
  'use strict'

  var FALLBACK = 'en'
  var LANGUAGES = ['en', 'es', 'it']
  var STORAGE_KEY = 'ambora.language'
  var LOAD_TIMEOUT_MS = 3000

  var catalogs = {}
  var language = FALLBACK

  function supported(code) {
    return LANGUAGES.indexOf(code) !== -1
  }

  function load(code) {
    if (catalogs[code]) return Promise.resolve()
    return fetch('locales/' + code + '/remote.json')
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      })
      .then(function (catalog) {
        catalogs[code] = catalog
      })
  }

  function lookup(code, key) {
    var node = catalogs[code]
    var parts = key.split('.')
    for (var i = 0; node && i < parts.length; i++) node = node[parts[i]]
    return typeof node === 'string' ? node : null
  }

  function find(code, key, count) {
    if (typeof count !== 'number') return lookup(code, key)
    return (
      lookup(code, key + '_' + new Intl.PluralRules(code).select(count)) ||
      lookup(code, key + '_other')
    )
  }

  /** Translate a key. The result is plain text: escape it before using it as HTML. */
  function t(key, params) {
    var values = params || {}
    var text = find(language, key, values.count) || find(FALLBACK, key, values.count) || key
    return text.replace(/{{(\w+)}}/g, function (match, name) {
      return name in values ? String(values[name]) : match
    })
  }

  /** Fill in the elements of the static page that carry a translation key. */
  function translatePage() {
    document.documentElement.lang = language
    var texts = document.querySelectorAll('[data-i18n]')
    for (var i = 0; i < texts.length; i++) {
      texts[i].textContent = t(texts[i].getAttribute('data-i18n'))
    }
    var labels = document.querySelectorAll('[data-i18n-label]')
    for (var j = 0; j < labels.length; j++) {
      var label = t(labels[j].getAttribute('data-i18n-label'))
      labels[j].setAttribute('aria-label', label)
      if (labels[j].title) labels[j].title = label
    }
  }

  var requested = null
  var onChange = null

  /**
   * Switch to a language once its catalog is here. Never rejects: a phone that
   * can't load a catalog keeps working in the language it has, and tries again
   * the next time the desktop sends its state.
   */
  function setLanguage(code) {
    if (!supported(code)) return Promise.resolve()
    requested = code
    if (code === language && catalogs[code]) return Promise.resolve()
    return Promise.all([load(FALLBACK), load(code)])
      .then(function () {
        // A newer choice arrived while this one was loading.
        if (requested !== code) return
        language = code
        try {
          localStorage.setItem(STORAGE_KEY, code)
        } catch (e) {
          // Storage unavailable: the desktop sends its language on every connection.
        }
        translatePage()
        onChange()
      })
      .catch(function (error) {
        console.warn('[i18n] Could not switch to ' + code + ':', error)
      })
  }

  /**
   * Start in the last language the desktop sent. `listener` runs after every
   * change of language. Resolves after a while even if the catalog is still
   * loading, because connecting to the desktop matters more than the language.
   */
  function start(listener) {
    onChange = listener
    var stored = null
    try {
      stored = localStorage.getItem(STORAGE_KEY)
    } catch (e) {
      // Storage unavailable: start in the fallback language.
    }
    return Promise.race([
      setLanguage(supported(stored) ? stored : FALLBACK),
      new Promise(function (resolve) {
        setTimeout(resolve, LOAD_TIMEOUT_MS)
      }),
    ])
  }

  return { t: t, setLanguage: setLanguage, start: start }
})()
