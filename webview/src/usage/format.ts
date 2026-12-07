import { getLocale, useLocale, type Locale } from "../ui/i18n";
import { tUsage } from "../ui/i18n/usage";

export const tokenParts = ["input", "cacheRead", "cacheWrite", "output"] as const;

function usageFormats(locale: Locale) {
  const count = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const dateOptions = { month: "short", day: "numeric", timeZone: "UTC" } as const;
  const dateLocale = locale === "en" ? "en-GB" : locale;
  const localTime = (timeZone?: string) =>
    new Intl.DateTimeFormat(dateLocale, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    });
  return {
    locale,
    count,
    compact: new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }),
    usd: new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      maximumSignificantDigits: 10,
    }),
    shortDay: new Intl.DateTimeFormat(dateLocale, dateOptions),
    shortHour: new Intl.DateTimeFormat(dateLocale, {
      ...dateOptions,
      hour: "2-digit",
      minute: "2-digit",
    }),
    share: (numerator: number, denominator: number) =>
      denominator > 0
        ? percent.format(numerator / denominator)
        : tUsage("notAvailable", undefined, locale),
    browserTime: localTime(),
    localTime,
  };
}
const formats = { en: usageFormats("en"), "zh-CN": usageFormats("zh-CN") };
export function useUsageFormat() {
  return formats[useLocale()];
}
export function formatRecordTime(date: Date, timeZone?: string, locale: Locale = getLocale()) {
  const { localTime, browserTime } = formats[locale];
  return (timeZone ? localTime(timeZone) : browserTime).format(date);
}
