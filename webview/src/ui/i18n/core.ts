import { useCallback, useSyncExternalStore } from "react";

import {
  readOverride,
  subscribeLocale,
  getLocale,
  translate as translateMessage,
  type Locale,
  type MessageParams,
  type MessageCatalog,
} from "./locale";
export * from "./locale";
export function useLocaleOverride() {
  return useSyncExternalStore(subscribeLocale, readOverride, readOverride);
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

export interface Translator<T extends MessageCatalog> {
  readonly t: <K extends keyof T & string>(
    key: K,
    params?: MessageParams,
    locale?: Locale,
  ) => string;
  readonly useT: () => <K extends keyof T & string>(key: K, params?: MessageParams) => string;
}

export function createTranslator<T extends MessageCatalog>(catalog: T): Translator<T> {
  function translate<K extends keyof T & string>(
    key: K,
    params?: MessageParams,
    locale: Locale = getLocale(),
  ): string {
    return translateMessage(catalog, key, params, locale);
  }

  function useT(): <K extends keyof T & string>(key: K, params?: MessageParams) => string {
    const locale = useLocale();
    return useCallback(
      <K extends keyof T & string>(key: K, params?: MessageParams) =>
        translate(key, params, locale),
      [locale],
    );
  }

  return { t: translate, useT };
}
