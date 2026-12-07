import { addMonths } from './subscription';
import { followingMeetingDay, localDate, meetingWeekday, parseMeetingDate } from './meetingCalendar';

const DAY = 86400000;

export function reminderDay(now: Date) {
  return parseMeetingDate(localDate(now))!;
}

export function meetingReminder(day: Date, weekday: number) {
  const remaining = (weekday - meetingWeekday(day) + 7) % 7;
  if (remaining !== 0 && remaining !== 3) return null;
  return { meeting: localDate(new Date(day.getTime() + remaining * DAY)), advance: remaining === 3 };
}

export function pastFineMonth(createdAt: Date, today: Date) {
  return localDate(today) >= localDate(addMonths(new Date(localDate(createdAt) + 'T00:00:00Z'), 1));
}

export function loanReminderDate(dueDate: Date | null, weekday: number) {
  return dueDate ? localDate(followingMeetingDay(dueDate, weekday)) : null;
}

export function repaymentReminder(today: Date, due: string | null) {
  if (!due) return null;
  if (localDate(today) === due) return 'D0';
  return localDate(new Date(today.getTime() + 5 * DAY)) === due ? 'D5' : null;
}
