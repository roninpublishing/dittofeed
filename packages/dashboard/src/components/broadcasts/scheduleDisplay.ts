import { zonedTimeToUtc } from "date-fns-tz";

export function timezoneAbbreviation(
  scheduledAt: string,
  timezone: string,
): string | null {
  try {
    const instant = zonedTimeToUtc(scheduledAt, timezone);
    if (Number.isNaN(instant.getTime())) {
      return null;
    }
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "short",
    }).formatToParts(instant);
    return parts.find((part) => part.type === "timeZoneName")?.value ?? null;
  } catch {
    return null;
  }
}

export function formatScheduledAtLabel({
  scheduledAt,
  timezone,
}: {
  scheduledAt: string;
  timezone?: string;
}): string {
  const time = scheduledAt.substring(0, 16);
  if (!timezone) {
    return time;
  }
  const abbreviation = timezoneAbbreviation(scheduledAt, timezone);
  return `${time} ${abbreviation ?? timezone}`;
}

export function resolveDefaultTimezone({
  current,
  supported,
  candidates,
}: {
  current?: string;
  supported: readonly string[];
  candidates: readonly (string | undefined)[];
}): string | undefined {
  if (current) {
    return current;
  }
  for (const candidate of candidates) {
    if (candidate && (candidate === "UTC" || supported.includes(candidate))) {
      return candidate;
    }
  }
  return undefined;
}

export function browserTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export const TIMEZONE_TOOLTIP =
  "Sends once at the scheduled date and time in this timezone. Each recipient is sent at the same moment, not at their own local time.";
