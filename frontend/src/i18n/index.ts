/**
 * vue-i18n instance for the product frontend.
 *
 * Locale resolution order (see `detectLocale`): the locally persisted preference
 * (`app.locale`) wins, then the first supported browser/OS language, then English.
 * English is the fallback locale, so a key missing from the active table still renders text
 * instead of a raw key path.
 *
 * Components and renderers share this instance through the application plugin and the `t()` entry point.
 */
import { createI18n } from "vue-i18n";
import zhCN from "./locales/zh-CN.ts";
import en from "./locales/en.ts";
import { appStorage } from "../utils/appStorage.ts";

/** Locales the product supports. Identifiers match the backend i18n negotiation set. */
export const SUPPORTED_LOCALES = ["zh-CN", "en"] as const;

/** A supported locale identifier. */
export type AppLocale = (typeof SUPPORTED_LOCALES)[number];
export type LocalePreference = AppLocale | 'system';

/** Product default when no preference is stored and the browser language is not supported. */
export const DEFAULT_LOCALE: AppLocale = "en";

/** Locale used when the active table misses a key. */
export const FALLBACK_LOCALE: AppLocale = "en";

/**
 * Preference key. Goes through `appStorage` (desktop userData / browser localStorage) exactly
 * like the theme preference, so the two appearance preferences persist through the same boundary.
 */
export const LOCALE_STORAGE_KEY = "app.locale";

/** Narrow an arbitrary value (stored preference, browser language) to a supported locale. */
export function isAppLocale(value: unknown): value is AppLocale {
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/**
 * Map a BCP 47 tag onto a supported locale: `zh`, `zh-CN`, `zh-Hans-CN` … → `zh-CN`;
 * `en`, `en-US` … → `en`. Unknown tags return null so the caller can fall through.
 */
export function normalizeLocaleTag(tag: string): AppLocale | null {
  const lower = tag.trim().toLowerCase();
  if (lower === "") return null;
  if (lower === "zh" || lower.startsWith("zh-")) return "zh-CN";
  if (lower === "en" || lower.startsWith("en-")) return "en";
  return null;
}

/** Read the persisted preference; storage failures (private mode, bridge down) mean "nothing stored". */
export function readStoredLocale(): AppLocale | null {
  try {
    const stored = appStorage.getItem(LOCALE_STORAGE_KEY);
    return isAppLocale(stored) ? stored : null;
  } catch {
    return null;
  }
}

/** No explicit preference (including older installations) means follow the system. */
export function readLocalePreference(): LocalePreference {
  return readStoredLocale() ?? 'system';
}

export function detectSystemLocale(): AppLocale {
  const browser = typeof navigator !== 'undefined'
    ? navigator.languages?.length ? navigator.languages : [navigator.language]
    : [];
  for (const tag of browser) {
    const normalized = tag ? normalizeLocaleTag(tag) : null;
    if (normalized) return normalized;
  }
  return DEFAULT_LOCALE;
}

/**
 * Initial locale: stored preference → browser language → product default.
 * The browser may advertise several languages; the first supported one wins.
 */
export function detectLocale(): AppLocale {
  // Test pin: node test bundles each file separately, so a shared setLocale call
  // cannot reach every instance. The env var is checked first and only set by
  // tests/run.mjs; browsers never define it.
  const envRecord: Record<string, string | undefined> | undefined =
    typeof globalThis !== "undefined"
      ? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
      : undefined;
  const pinned = envRecord?.ANYWHERE_TEST_LOCALE;
  if (pinned === "zh-CN" || pinned === "en") return pinned;
  const stored = readStoredLocale();
  if (stored) return stored;
  return detectSystemLocale();
}

/** The single i18n instance; `legacy: false` exposes the Composition API `Composer`. */
export const i18n = createI18n({
  legacy: false,
  locale: detectLocale(),
  fallbackLocale: FALLBACK_LOCALE,
  messages: {
    "zh-CN": zhCN,
    en,
  },
  // A missing key is a table gap, not a user-visible event: keep the console quiet in dev so the
  // skeleton does not spam warnings while most copy is still hardcoded.
  missingWarn: false,
  fallbackWarn: false,
});

/** Switch the active locale of the shared instance (persistence is the caller's business). */
export function setI18nLocale(locale: AppLocale): void {
  i18n.global.locale.value = locale;
}

/** Reflect the active locale on `<html lang>` so the document advertises its language. */
export function applyDocumentLocale(locale: AppLocale): void {
  if (typeof document !== "undefined") document.documentElement.lang = locale;
}
