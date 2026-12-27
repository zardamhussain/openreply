"use client";

import { createContext, useContext, useEffect, useMemo } from "react";
import { createTranslator, type Locale, type Messages } from "./core";

// Shared components on the English marketing pages work without a provider.
const I18nContext = createContext(createTranslator("en"));

export function I18nProvider({
  locale,
  messages,
  children,
}: {
  locale: Locale;
  messages?: Messages;
  children: React.ReactNode;
}) {
  const value = useMemo(
    () => createTranslator(locale, messages),
    [locale, messages]
  );

  useEffect(() => {
    const previous = document.documentElement.lang;
    document.documentElement.lang = locale;
    return () => {
      document.documentElement.lang = previous;
    };
  }, [locale]);

  return (
    <I18nContext.Provider value={value}>
      <div lang={locale} className="contents">
        {children}
      </div>
    </I18nContext.Provider>
  );
}

export function useI18n() {
  return useContext(I18nContext);
}
