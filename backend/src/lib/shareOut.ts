import { interestTiming } from './loanInterest';

export const shareOutFormulas = ['KIKOBA_EQUAL_V1', 'KIKOBA_FULL_POOL_V1', 'VICOBA_SHARES_V1'] as const;
export type ShareOutFormula = typeof shareOutFormulas[number];

type MemberAmount = { userId: string; amount: number };
type LoanInterest = MemberAmount & { createdAt: Date; interestDueAt: Date | null; notes?: string | null; meetingWeekday?: number };
type Debt = { userId: string; status: string; amountPaid: number };
type ShareOutInput = {
  meetingDayOfWeek?: number;
  formula?: ShareOutFormula;
  members: { userId: string; fullName: string; isActive?: boolean }[];
  shares: { userId: string; sharesCount: number; amountPaid: number; socialFundPaid: number }[];
  papoAccounts: { userId: string; mandatoryBalance: number }[];
  mandatoryPapoAmount?: number;
  periodicPapo: MemberAmount[];
  interest: LoanInterest[];
  loans: (Debt & { totalRepayable: number })[];
  topUps: (Debt & { totalPayable: number; principalAmount: number })[];
  unpaidFines: MemberAmount[];
  unpaidPapoInterest?: MemberAmount[];
  paidFines: number;
  expenses: number;
};

const money = (value: number) => Math.max(0, Math.round(value * 100));
const sumMoney = (values: number[]) => values.reduce((sum, value) => sum + money(value), 0);

export function personalPapoRefundCents(paidCents: number, formula: string = 'KIKOBA_EQUAL_V1') {
  if (formula === 'KIKOBA_FULL_POOL_V1') return paidCents;
  return formula === 'KIKOBA_EQUAL_V1' ? Math.floor(paidCents / 2) : 0;
}

export function withoutMandatoryPapo<T extends {
  myPapoMandatory: number; myPapoMandatoryDebt: number; totalDeductions: number;
  grossPayout: number; netPayout: number; payoutAfterPapoRepayment: number;
}>(member: T): T {
  return {
    ...member, myPapoMandatory: 0, myPapoMandatoryDebt: 0,
    totalDeductions: Math.round((member.totalDeductions - member.myPapoMandatoryDebt) * 100) / 100,
    grossPayout: Math.round((member.grossPayout - member.myPapoMandatory) * 100) / 100,
    payoutAfterPapoRepayment: member.netPayout,
  };
}

export function calculateShareOut(input: ShareOutInput) {
  const timelyByUser = new Map<string, number>();
  const papoByUser = new Map<string, number>();
  let lateLoan = 0;
  let unknownLoan = 0;
  const add = (ledger: Map<string, number>, userId: string, amount: number) => {
    ledger.set(userId, (ledger.get(userId) ?? 0) + money(amount));
  };
  for (const payment of input.interest) {
    const timing = interestTiming(payment, payment.meetingWeekday ?? input.meetingDayOfWeek);
    if (timing === 'ON_TIME') add(timelyByUser, payment.userId, payment.amount);
    else if (timing === 'LATE') lateLoan += money(payment.amount);
    else unknownLoan += money(payment.amount);
  }
  for (const payment of input.periodicPapo) add(papoByUser, payment.userId, payment.amount);
  for (const topUp of input.topUps) {
    add(papoByUser, topUp.userId, Math.min(topUp.amountPaid, topUp.totalPayable - topUp.principalAmount));
  }
  let papoPool = 0;
  for (const amount of papoByUser.values()) papoPool += amount - personalPapoRefundCents(amount, input.formula);

  const paidFines = money(input.paidFines);
  const expenses = money(input.expenses);
  const grossPool = papoPool + lateLoan + paidFines;
  const pool = Math.max(0, grossPool - expenses);
  const members = [...input.members].sort((left, right) => left.userId.localeCompare(right.userId));
  const eligible = members.filter(member => member.isActive !== false);
  const memberCount = eligible.length;
  const weights = eligible.map(member => ({
    userId: member.userId,
    weight: input.formula === 'VICOBA_SHARES_V1'
      ? input.shares.filter(row => row.userId === member.userId).reduce((sum, row) => sum + Math.max(0, row.sharesCount), 0)
      : 1,
  }));
  const totalWeight = weights.reduce((sum, row) => sum + row.weight, 0);
  const dividends = new Map<string, number>();
  if (totalWeight > 0) {
    const divisor = BigInt(totalWeight);
    const portions = weights.filter(row => row.weight > 0).map(row => {
      const numerator = BigInt(pool) * BigInt(row.weight);
      const cents = Number(numerator / divisor);
      dividends.set(row.userId, cents);
      return { userId: row.userId, cents, remainder: numerator % divisor };
    }).sort((a, b) => a.remainder === b.remainder ? a.userId.localeCompare(b.userId) : a.remainder > b.remainder ? -1 : 1);
    const remainder = pool - portions.reduce((sum, row) => sum + row.cents, 0);
    for (const row of portions.slice(0, remainder)) dividends.set(row.userId, row.cents + 1);
  }
  const membersPayout = members.map(member => {
    const myShares = input.shares.filter(row => row.userId === member.userId);
    const capital = sumMoney(myShares.map(row => row.amountPaid));
    const social = sumMoney(myShares.map(row => row.socialFundPaid));
    const account = input.papoAccounts.find(row => row.userId === member.userId);
    const mandatoryDebt = money(account?.mandatoryBalance ?? (member.isActive === false ? 0 : input.mandatoryPapoAmount ?? 0));
    const timely = timelyByUser.get(member.userId) ?? 0;
    const papoPaid = papoByUser.get(member.userId) ?? 0;
    const papoRefund = personalPapoRefundCents(papoPaid, input.formula);
    const dividend = dividends.get(member.userId) ?? 0;
    const papoInterestDebt = sumMoney((input.unpaidPapoInterest ?? []).filter(row => row.userId === member.userId).map(row => row.amount));
    const loanDebt = sumMoney(input.loans.filter(row => row.userId === member.userId &&
      ['DISBURSED','OVERDUE','REPAYMENT_PENDING'].includes(row.status)).map(row => row.totalRepayable - row.amountPaid));
    const topUpDebt = sumMoney(input.topUps.filter(row => row.userId === member.userId &&
      ['ACTIVE','OVERDUE','REPAYMENT_PENDING'].includes(row.status)).map(row => row.totalPayable - row.amountPaid));
    const fineDebt = sumMoney(input.unpaidFines.filter(row => row.userId === member.userId).map(row => row.amount));
    const debt = papoInterestDebt + loanDebt + topUpDebt + fineDebt;
    const gross = capital + social + mandatoryDebt + timely + papoRefund + dividend;
    const net = Math.max(0, gross - mandatoryDebt - debt);
    return {
      ...member,
      mySharesCount: myShares.reduce((sum, row) => sum + row.sharesCount, 0),
      myCapital: capital / 100,
      mySocialFund: social / 100,
      myPapoMandatory: mandatoryDebt / 100,
      myPapoMandatoryDebt: mandatoryDebt / 100,
      myPapoInterestDebt: papoInterestDebt / 100,
      myLoanDebt: loanDebt / 100,
      myPapoTopUpDebt: topUpDebt / 100,
      myUnpaidFines: fineDebt / 100,
      otherDeductions: debt / 100,
      balanceToCollect: Math.max(0, debt - (gross - mandatoryDebt)) / 100,
      myOnTimeLoanInterest: timely / 100,
      myPapoInterestPaid: papoPaid / 100,
      myPapoInterestRefund: papoRefund / 100,
      estimatedProfitDividend: dividend / 100,
      totalDeductions: (debt + mandatoryDebt) / 100,
      grossPayout: gross / 100,
      netPayout: net / 100,
      payoutAfterPapoRepayment: (net + mandatoryDebt) / 100,
    };
  });

  return {
    totalGroupSharesValue: sumMoney(input.shares.map(row => row.amountPaid)) / 100,
    totalGroupSocialFund: sumMoney(input.shares.map(row => row.socialFundPaid)) / 100,
    distributableProfitPool: pool / 100,
    totalExpenses: expenses / 100,
    groupPool: {
      memberCount,
      unallocatedProfit: totalWeight > 0 ? 0 : pool / 100,
      papoInterestPool: papoPool / 100,
      lateLoanInterestPool: lateLoan / 100,
      unclassifiedLoanInterest: unknownLoan / 100,
      finesPool: paidFines / 100,
      expenses: expenses / 100,
      expenseShortfall: Math.max(0, expenses - grossPool) / 100,
      totalDistributableProfit: pool / 100,
    },
    membersPayout,
  };
}
