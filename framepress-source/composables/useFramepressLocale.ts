import english from '~/shared/messages.en.json'
import type { LanguagePreference } from '~/shared/workflow-settings'

type FramepressLocale = 'es' | 'en'
type Values = Record<string, string | number | undefined>

const translations: Readonly<Record<string, string>> = english

export function useFramepressLocale() {
  const locale = useState<FramepressLocale>('framepress-locale', () => 'es')

  function setLanguage(preference: LanguagePreference, systemLanguages?: readonly string[]) {
    if (preference !== 'system') {
      locale.value = preference
      return
    }
    const candidates = systemLanguages ?? (import.meta.client ? navigator.languages : [])
    for (const candidate of candidates) {
      const language = candidate.toLowerCase().split(/[-_]/)[0]
      if (language === 'es' || language === 'en') {
        locale.value = language
        return
      }
    }
    locale.value = 'en'
  }

  function t(source: string, values?: Values) {
    const message = locale.value === 'en' && Object.hasOwn(translations, source) ? translations[source]! : source
    if (!values) return message
    return message.replace(/\{([a-z][a-z0-9_]*)\}/gi, (placeholder, key: string) => {
      const value = Object.hasOwn(values, key) ? values[key] : undefined
      return value === undefined ? placeholder : String(value)
    })
  }

  return { locale: readonly(locale), setLanguage, t }
}
