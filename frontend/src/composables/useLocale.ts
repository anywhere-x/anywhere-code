/**
 * Active UI language, shared by every component that reads or changes it.
 *
 * The state lives at module scope on purpose: the i18n instance is a singleton, so a per-call
 * `ref` would let two components disagree about which language is active. Callers get the same
 * read-only ref, and `setLocale` is the only writer.
 *
 * Persistence goes through `appStorage` under `app.locale`, the same boundary the theme
 * preference uses (desktop userData with a browser localStorage fallback), so the choice survives
 * restarts and is picked up by `detectLocale` on the next cold start.
 */
import { computed, readonly, ref } from "vue";
import {
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  applyDocumentLocale,
  detectLocale,
  detectSystemLocale,
  i18n,
  isAppLocale,
  readLocalePreference,
  setI18nLocale,
  type AppLocale,
  type LocalePreference,
} from "../i18n/index.ts";
import { appStorage } from "../utils/appStorage.ts";

/** Active locale, initialised through the same resolution order the i18n instance used. */
const activeLocale = ref<AppLocale>(detectLocale());
const preference = ref<LocalePreference>(readLocalePreference());

/** Locale → message key of its label; each language names itself, so the option text is stable. */
const LOCALE_LABEL_KEYS: Record<AppLocale, string> = {
  "zh-CN": "locale.zh-CN",
  en: "locale.en",
};

/**
 * Translate a message key.
 *
 * Deliberately keyed by plain string: the tables are flat and until copy migration finishes most
 * keys do not exist yet, so a literal-union type would reject them at the call site. A missing key
 * falls back to English, then to the key itself.
 */
export function translate(key: string, params?: Record<string, unknown>): string {
  return String(params ? i18n.global.t(key, params) : i18n.global.t(key));
}

/**
 * `translate` under the short name `t`.
 *
 * Plain `.ts` modules (utils, stores, view adapters) have no setup scope to destructure
 * `useLocale()` in, so they import `t` directly. It is the same function object, hence the same
 * message tables and the same active locale.
 */
export const t = translate;

/**
 * Whether `key` is a message in the active table.
 *
 * Use this before `t()` when the key is **data**, not a literal in our own source: `t()` compiles
 * whatever string it is given as a message template, so an engine- or MCP-supplied title
 * containing `{}` or `@:` would be read as an interpolation or a linked message. A key that is
 * not in the table returns false and the caller can show the original text untouched.
 */
export function hasMessage(key: string): boolean {
  // vue-i18n's te() resolves dotted keys as nested paths ("a.b" -> messages.a.b),
  // but this project's tables are flat records keyed by full dotted strings, so
  // te() is always false for them. Read the active table directly instead.
  if (key === "") return false;
  // `messages` is exposed as a reactive wrapper: unwrap it before indexing.
  const wrapped = i18n.global.messages as unknown as { value?: unknown } | Record<string, unknown>;
  const messages = (wrapped && typeof wrapped === "object" && "value" in wrapped ? wrapped.value : wrapped) as
    | Record<string, Record<string, unknown>>
    | undefined;
  const localeName = typeof i18n.global.locale === "string" ? i18n.global.locale : i18n.global.locale.value;
  const table = messages?.[localeName];
  return table != null && typeof table[key] === "string";
}

/**
 * Set the active locale.
 *
 * Switches the composer, mirrors the value onto `<html lang>`, then persists the preference.
 * A storage failure is swallowed: the switch still applies to the current session, only the
 * preference is not remembered.
 */
export function setLocale(next: LocalePreference): void {
  if (next !== 'system' && !isAppLocale(next)) return;
  preference.value = next;
  applyActiveLocale(next === 'system' ? detectSystemLocale() : next);
  try {
    appStorage.setItem(LOCALE_STORAGE_KEY, next);
  } catch {
    /* Storage unavailable: the switch still applies to this session. */
  }
}

function applyActiveLocale(next: AppLocale): void {
  activeLocale.value = next;
  setI18nLocale(next);
  applyDocumentLocale(next);
}

function onSystemLanguageChange(): void {
  if (preference.value === 'system') applyActiveLocale(detectSystemLocale());
}

/**
 * Apply the resolved locale to the composer and to `<html lang>`.
 * Called once on application start; it never writes the stored preference.
 */
export function initLocale(): void {
  preference.value = readLocalePreference();
  applyActiveLocale(detectLocale());
  if (typeof window !== 'undefined') {
    window.removeEventListener('languagechange', onSystemLanguageChange);
    window.addEventListener('languagechange', onSystemLanguageChange);
  }
}

/** Read-only active locale for components. */
export const locale = readonly(activeLocale);
export const localePreference = readonly(preference);

/** Language picker options: the locale value plus its self-named label. */
export const localeOptions = computed(() =>
  [
    { value: 'system' as const, label: translate('settings.appearance.themeSystem') },
    ...SUPPORTED_LOCALES.map((value) => ({ value, label: translate(LOCALE_LABEL_KEYS[value]) })),
  ],
);

/** Composable facade: the singleton state exposed the way components want it. */
export function useLocale() {
  return { locale, localePreference, setLocale, localeOptions, t: translate };
}
