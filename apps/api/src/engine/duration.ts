import type { Duration } from '@nodstep/shared';
import { config } from '../config';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function isWeekend(date: Date, timeZone: string): boolean {
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone }).format(date);
  return day === 'Sat' || day === 'Sun';
}

/** Add a duration to a time. Working days skip Saturday and Sunday in the company time zone. */
export function addDuration(from: Date, duration: Duration, timeZone = config.TIMEZONE): Date {
  let at = new Date(
    from.getTime() + (duration.minutes ?? 0) * MINUTE + (duration.hours ?? 0) * 60 * MINUTE + (duration.days ?? 0) * DAY,
  );
  for (let remaining = duration.workingDays ?? 0; remaining > 0; ) {
    at = new Date(at.getTime() + DAY);
    if (!isWeekend(at, timeZone)) remaining--;
  }
  return at;
}
