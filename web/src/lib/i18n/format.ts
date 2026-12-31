import { localeTag, type Locale } from "./locale";

type Instant = Date | number | string;

function instantValue(value: Instant): Date | number {
  if (typeof value !== "string") return value;
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/iu.test(value)) {
    throw new RangeError("Expected an ISO date or a timestamp with a UTC offset");
  }
  return Date.parse(value);
}

export function formatFor(language: Locale) {
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const defaultZone = (value: Instant) => typeof value === "string" && value.length === 10 ? "UTC" : localZone;
  const tag = localeTag(language);
  const number = new Intl.NumberFormat(tag);
  const list = new Intl.ListFormat(tag);

  function dateTimeFormat(timeZone: string, showTime: boolean) {
    return new Intl.DateTimeFormat(tag, {
      year: "numeric", month: "short", day: "numeric",
      ...(showTime ? { hour: "numeric", minute: "2-digit" } : {}),
      timeZone, timeZoneName: "short",
    });
  }

  return {
    date: (value: Instant, timeZone = defaultZone(value)) => dateTimeFormat(timeZone, false).format(instantValue(value)),
    datetime: (value: Instant, timeZone = defaultZone(value)) => dateTimeFormat(timeZone, true).format(instantValue(value)),
    number: (value: number) => number.format(value),
    currency: (amount: number, currency: string) => new Intl.NumberFormat(tag, {
      style: "currency", currency, currencyDisplay: "code",
    }).format(amount),
    list: (values: Iterable<string>) => list.format(values),
  };
}
