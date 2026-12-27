import { I18nProvider } from "@/lib/i18n/provider";
import { getMessages } from "@/lib/i18n";
import { getI18n } from "@/lib/i18n/server";
import LanguageSwitcher from "@/components/language-switcher";
import ThemeToggle from "@/components/theme-toggle";

// Keep request cookies below the root layout so marketing pages stay static.
export default async function LocalizedLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { locale } = await getI18n();
  return (
    <I18nProvider locale={locale} messages={getMessages(locale)}>
      <div className="flex items-center justify-end gap-2 px-5 pt-4">
        <LanguageSwitcher />
        <ThemeToggle />
      </div>
      {children}
    </I18nProvider>
  );
}
