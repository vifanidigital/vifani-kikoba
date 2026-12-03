import { followingMeetingDay, meetingDayEnd } from './meetingCalendar';

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

type LoanTerms = {
  disbursedAt: Date | null;
  repaymentMonths: number;
  principalAmount: number;
  totalRepayable: number;
  amountPaid: number;
};

export function unpaidInterestInstallments(loan: LoanTerms) {
  const months = Math.max(1, loan.repaymentMonths);
  const total = Math.max(0, Math.round((loan.totalRepayable - loan.principalAmount) * 100));
  const monthly = Math.round(total / (100 * months)) * 100;
  const paid = Math.max(0, Math.round(loan.amountPaid * 100));
  const start = loan.disbursedAt?.getTime();

  return Array.from({ length: months }, (_, index) => {
    const number = index + 1;
    const before = Math.min(total, monthly * index);
    const through = number === months ? total : Math.min(total, monthly * number);
    return {
      number,
      amount: Math.max(0, through - Math.max(paid, before)) / 100,
      dueAt: start === undefined ? null : new Date(start + number * MONTH_MS),
    };
  }).filter(installment => installment.amount > 0);
}

export const historicalInterestPrefix = 'historical-loan-interest:';

export function interestTiming(entry: { interestDueAt: Date | null; createdAt: Date; notes?: string | null }, weekday?: number) {
  if (entry.notes?.startsWith(historicalInterestPrefix + 'ON_TIME:')) return 'ON_TIME';
  if (entry.notes?.startsWith(historicalInterestPrefix + 'LATE:')) return 'LATE';
  if (!entry.interestDueAt) return 'UNKNOWN';
  const deadline = weekday === undefined ? entry.interestDueAt : new Date(meetingDayEnd(followingMeetingDay(entry.interestDueAt, weekday)).getTime() - 1);
  return entry.createdAt <= deadline ? 'ON_TIME' : 'LATE';
}
