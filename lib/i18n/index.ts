import {
  createTranslator,
  type Locale,
  type MessageKey,
  type Messages,
} from "./core";
import ptBRCatalog from "./pt-BR.json";
import ruCatalog from "./ru.json";
import zhTW from "./zh-TW.json";

export type { I18n, Locale, MessageKey, Messages, StaticMessageKey } from "./core";

export const LOCALE_COOKIE = "openreply-locale";

// Every catalog must translate exactly the same English keys. `satisfies` makes
// a missing key a compile error instead of an `undefined` at render time.
const ptBR = ptBRCatalog satisfies Record<MessageKey, string>;
const ru = ruCatalog satisfies Record<MessageKey, string>;
const catalogs: Record<Exclude<Locale, "en">, Messages> = {
  "zh-TW": zhTW,
  "pt-BR": ptBR,
  ru,
};

export function isLocale(value: unknown): value is Locale {
  return value === "en" || value === "zh-TW" || value === "pt-BR" || value === "ru";
}

export function resolveLocale(value: unknown): Locale {
  return isLocale(value) ? value : "en";
}

/** The catalog for a locale, or undefined for English (the source language). */
export function getMessages(locale: Locale): Messages | undefined {
  return locale === "en" ? undefined : catalogs[locale];
}

export function createI18n(locale: Locale) {
  return createTranslator(locale, getMessages(locale));
}
