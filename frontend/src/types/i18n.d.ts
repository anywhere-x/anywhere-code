/**
 * Type surface of the i18n skeleton.
 *
 * The runtime module (`src/i18n/index.ts`) exports the locale union and the detection helpers and
 * already provides the `$t` / `$i18n` globals through vue-i18n's own `ComponentCustomProperties`
 * augmentation, so this file must not redeclare them — two declarations of the same global would
 * have to agree exactly, and the library's is the authority.
 *
 * What is added here is the key set:
 *
 * - `MessageKey` is derived from the Chinese table, which is the source of truth for the key set
 *   (English is a translation of it). Deriving instead of hand-writing keeps the two tables from
 *   drifting.
 * - `LocaleMessages` is the shared shape both tables must satisfy, so `en.ts` cannot silently
 *   introduce a key that `zh-CN.ts` does not have.
 *
 * `translate()` in `composables/useLocale.ts` still accepts a plain `string`: most keys do not
 * exist yet and copy migration will add them slice by slice, so a strict literal-union parameter
 * would reject call sites that are added before their table entries.
 */
import type zhCN from "../i18n/locales/zh-CN";

/** Every key registered in the message tables. */
export type MessageKey = keyof typeof zhCN;

/** Shape both locale tables share: flat dotted keys mapped to their translated text. */
export type LocaleMessages = Record<MessageKey, string>;
