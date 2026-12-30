const messages = require('./native-messages.en.json')

const placeholder = /\{([a-z][a-z0-9_]*)\}/gi
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const templates = Object.keys(messages)
  .filter(source => source.includes('{'))
  .sort((a, b) => b.length - a.length)
  .map(source => {
    const parts = source.split(placeholder)
    const names = parts.filter((_, index) => index % 2 !== 0)
    const pattern = parts.map((part, index) => index % 2 ? '(.+?)' : escapeRegex(part)).join('')
    return { source, names, pattern: new RegExp(`^${pattern}$`) }
  })

function createNativeLocale() {
  let language = 'es'

  function setPreference(preference, systemLanguages = []) {
    const preferred = systemLanguages.map(value => String(value).toLowerCase().split(/[-_]/)[0])
    language = preference === 'system'
      ? preferred.find(value => value === 'es' || value === 'en') || 'en'
      : preference === 'en' ? 'en' : 'es'
  }

  function t(source, values) {
    const message = language === 'en' && Object.hasOwn(messages, source) ? messages[source] : source
    return values ? message.replace(placeholder, (token, key) => Object.hasOwn(values, key) ? String(values[key]) : token) : message
  }

  function diagnostic(message) {
    if (language === 'es' || typeof message !== 'string') return message
    if (Object.hasOwn(messages, message)) return messages[message]
    for (const { source, names, pattern } of templates) {
      const match = pattern.exec(message)
      if (match) return t(source, Object.fromEntries(names.map((name, index) => [
        name, name === 'label' ? t(match[index + 1]) : match[index + 1],
      ])))
    }
    return message
  }

  return { setPreference, t, diagnostic, currentLocale: () => language }
}

module.exports = { createNativeLocale }
