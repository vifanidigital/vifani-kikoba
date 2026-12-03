import { addMonths } from './subscription';
import { followingMeetingDay, localDate } from './meetingCalendar';

export const loanRate = 10;
export const duplicateLoanStatus = 'VOID_DUPLICATE';
const round = (amount: number) => Math.round(amount * 100) / 100;
export const calendarLoanDue = (disbursedAt: Date, months: number, weekday?: number) => {
  const calendar = new Date(localDate(disbursedAt) + 'T00:00:00Z');
  return followingMeetingDay(addMonths(calendar, months), weekday);
};

export type Repayment = {
  id: string;
  requestedAt: string;
  receivedAt?: string;
  principal: number;
  first: number;
  second: number;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reason: string;
};

export type RepaymentPlan = {
  principalPaid: number;
  meetingWeekday?: number;
  firstPaid: boolean;
  firstInterestCredit?: number;
  secondInterestCredit?: number;
  secondPaid: boolean;
  latest: Repayment | null;
  history?: Repayment[];
};

export const blankRepaymentPlan: RepaymentPlan = { principalPaid: 0, firstPaid: false, secondPaid: false, latest: null };

export function repaymentQuote(principal: number, plan: RepaymentPlan, disbursedAt: Date, now: Date, weekday?: number) {
  const principalRemaining = Math.max(0, round(principal - plan.principalPaid));
  const firstDue = calendarLoanDue(disbursedAt, 1, plan.meetingWeekday ?? weekday);
  const secondDue = calendarLoanDue(disbursedAt, 2, plan.meetingWeekday ?? weekday);
  const firstInterest = plan.firstPaid ? 0 : Math.max(0, round(principal * loanRate / 100 - (plan.firstInterestCredit ?? 0)));
  const secondInterest = plan.secondPaid ? 0 : Math.max(0, round(principalRemaining * loanRate / 100 - (plan.secondInterestCredit ?? 0)));
  const secondRequired = now >= secondDue;
  return { principalRemaining, firstDue, secondDue, firstInterest, secondInterest, secondRequired,
    dueBalance: round(principalRemaining + firstInterest + (secondRequired ? secondInterest : 0)) };
}

export function quotePayment(quote: ReturnType<typeof repaymentQuote>, principal: number, includeSecond: boolean) {
  if (!Number.isFinite(principal) || principal < 0 || principal > quote.principalRemaining || round(principal) !== principal) return null;
  const second = includeSecond || quote.secondRequired ? quote.secondInterest : 0;
  if (principal + quote.firstInterest + second <= 0) return null;
  return { principal, first: quote.firstInterest, second };
}

export function currentLoanQuote(loan: { repaymentPlan: unknown; disbursedAt: Date | null; principalAmount: number }, now = new Date(), weekday?: number) {
  return loan.repaymentPlan && loan.disbursedAt
    ? repaymentQuote(loan.principalAmount, loan.repaymentPlan as RepaymentPlan, loan.disbursedAt, now, weekday)
    : null;
}

export function loanPastDue(quote: ReturnType<typeof repaymentQuote>, now: Date) {
  const today = localDate(now);
  return (quote.firstInterest > 0 && today > localDate(quote.firstDue)) ||
    ((quote.principalRemaining > 0 || quote.secondInterest > 0) && today > localDate(quote.secondDue));
}
