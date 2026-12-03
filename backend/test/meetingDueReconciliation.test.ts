import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalShares, loanBalance } from '../src/lib/memberFinance';
import { interestTiming } from '../src/lib/loanInterest';
import { blankRepaymentPlan, calendarLoanDue, loanPastDue, repaymentQuote } from '../src/lib/loanRepayment';
import { localDate, parseMeetingDate } from '../src/lib/meetingCalendar';
import { calculateShareOut } from '../src/lib/shareOut';

const eat = (date: string) => parseMeetingDate(date)!;

test('Tuesday maturities remain on time through the following Thursday meeting', () => {
  assert.equal(localDate(calendarLoanDue(eat('2026-10-01'), 2, 4)), '2026-12-03');
  assert.equal(localDate(calendarLoanDue(eat('2026-09-24'), 2, 4)), '2026-11-26');
  assert.equal(localDate(calendarLoanDue(eat('2026-10-03'), 2, 4)), '2026-12-03');
  const firstQuote = repaymentQuote(10000, blankRepaymentPlan, eat('2026-10-24'), eat('2026-11-26'), 4);
  assert.equal(loanPastDue(firstQuote, eat('2026-11-26')), false);
  assert.equal(loanPastDue(firstQuote, eat('2026-11-27')), true);
  const oldDeadline = new Date('2026-12-01T20:59:59.999Z');
  assert.equal(interestTiming({ interestDueAt: oldDeadline, createdAt: eat('2026-12-02') }, 4), 'ON_TIME');
  assert.equal(interestTiming({ interestDueAt: oldDeadline, createdAt: new Date('2026-12-03T20:59:59.999Z') }, 4), 'ON_TIME');
  assert.equal(interestTiming({ interestDueAt: oldDeadline, createdAt: eat('2026-12-04') }, 4), 'LATE');
});

test('latest contribution replaces a duplicate on the same East Africa day and paid loans have zero debt', () => {
  const rows = canonicalShares([
    { id: 'first', userId: 'member', meetingDate: eat('2026-12-03'), createdAt: eat('2026-12-03'), sharesCount: 1, amountPaid: 5000, socialFundPaid: 0 },
    { id: 'second', userId: 'member', meetingDate: new Date('2026-12-03T07:00:00Z'), createdAt: eat('2026-12-04'), sharesCount: 2, amountPaid: 10000, socialFundPaid: 0 },
  ]);
  assert.deepEqual(rows.map(row => row.id), ['second']);
  assert.equal(loanBalance({ status: 'PAID', fundedAmount: 500000, repaymentPlan: blankRepaymentPlan,
    disbursedAt: eat('2026-10-01'), principalAmount: 500000, totalRepayable: 590000, amountPaid: 590000 }, 4), 0);
  const result = calculateShareOut({
    meetingDayOfWeek: 4, members: [{ userId: 'member', fullName: 'Mwanachama' }], shares: rows,
    papoAccounts: [{ userId: 'member', mandatoryBalance: 0 }], mandatoryPapoAmount: 50000,
    periodicPapo: [], interest: [{ userId: 'member', amount: 40000, createdAt: eat('2026-12-02'), interestDueAt: eat('2026-12-01') }],
    loans: [], topUps: [], unpaidFines: [], paidFines: 0, expenses: 0,
  });
  assert.equal(result.membersPayout[0].myOnTimeLoanInterest, 40000);
  assert.equal(result.membersPayout[0].totalDeductions, 0);
  assert.equal(result.membersPayout[0].netPayout, 50000);
});
