import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateShareOut } from '../src/lib/shareOut';
import { meetingReminder, pastFineMonth, reminderDay } from '../src/lib/smsReminderCalendar';

const input = {
  members: [{ userId: 'a', fullName: 'A' }, { userId: 'b', fullName: 'B' }],
  shares: [{ userId: 'a', sharesCount: 1, amountPaid: 5000, socialFundPaid: 2000 },
    { userId: 'b', sharesCount: 3, amountPaid: 15000, socialFundPaid: 2000 }],
  papoAccounts: [], periodicPapo: [{ userId: 'a', amount: 1000 }],
  interest: [{ userId: 'a', amount: 500, createdAt: new Date('2026-12-03'), interestDueAt: new Date('2026-12-03') },
    { userId: 'b', amount: 200, createdAt: new Date('2026-12-04'), interestDueAt: new Date('2026-12-03') }],
  loans: [], topUps: [], unpaidFines: [], paidFines: 100, expenses: 0,
};

test('the seasonal formulas retain personal capital and allocate the correct Papo share and profit', () => {
  const legacy = calculateShareOut(input);
  const equal = calculateShareOut({ ...input, formula: 'KIKOBA_FULL_POOL_V1' });
  const proportional = calculateShareOut({ ...input, formula: 'VICOBA_SHARES_V1' });
  assert.equal(legacy.membersPayout[0].myPapoInterestRefund, 500);
  assert.equal(equal.membersPayout[0].myPapoInterestRefund, 1000);
  assert.equal(equal.membersPayout[1].myPapoInterestRefund, 0);
  assert.equal(equal.groupPool.papoInterestPool, 0);
  assert.deepEqual(equal.membersPayout.map(row => row.estimatedProfitDividend), [150, 150]);
  assert.deepEqual(proportional.membersPayout.map(row => row.estimatedProfitDividend), [325, 975]);
  assert.equal(proportional.membersPayout[0].myOnTimeLoanInterest, 500);
  assert.equal(proportional.membersPayout[1].myCapital, 15000);
  const rounding = calculateShareOut({ ...input, paidFines: 100.01, formula: 'VICOBA_SHARES_V1' });
  assert.deepEqual(rounding.membersPayout.map(row => row.estimatedProfitDividend), [325, 975.01]);
});

test('equal profit returns interest paid on voluntary Papo without refunding its principal as interest', () => {
  const result = calculateShareOut({ ...input, formula: 'KIKOBA_FULL_POOL_V1',
    topUps: [{ userId: 'b', status: 'PAID', principalAmount: 10000, totalPayable: 11000, amountPaid: 11000 }],
  });
  assert.equal(result.membersPayout[1].myPapoInterestRefund, 1000);
  assert.equal(result.membersPayout[1].estimatedProfitDividend, 150);
  assert.equal(result.groupPool.papoInterestPool, 0);
});

test('reminders use East African meeting days and a full calendar month for fines', () => {
  assert.deepEqual(meetingReminder(reminderDay(new Date('2026-11-30T05:00:00Z')), 4), { meeting: '2026-12-03', advance: true });
  assert.deepEqual(meetingReminder(reminderDay(new Date('2026-12-03T05:00:00Z')), 4), { meeting: '2026-12-03', advance: false });
  const imposed = new Date('2026-10-31T21:00:00Z');
  assert.equal(pastFineMonth(imposed, reminderDay(new Date('2026-11-30T05:00:00Z'))), false);
  assert.equal(pastFineMonth(imposed, reminderDay(new Date('2026-12-01T05:00:00Z'))), true);
  assert.equal(pastFineMonth(imposed, reminderDay(new Date('2026-12-02T05:00:00Z'))), true);
});
