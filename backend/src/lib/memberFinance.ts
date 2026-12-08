import { personalPapoRefundCents } from './shareOut';
import type { Prisma } from '@prisma/client';
import { localDate } from './meetingCalendar';
import { interestTiming } from './loanInterest';
import { currentLoanQuote, duplicateLoanStatus, loanPastDue, type RepaymentPlan } from './loanRepayment';

export function canonicalShares<T extends { id: string; userId: string; meetingDate: Date; createdAt: Date }>(rows: T[]) {
  const byDay = new Map<string, T>();
  for (const row of rows) {
    const key = row.userId + ':' + localDate(row.meetingDate);
    const previous = byDay.get(key);
    if (!previous || row.createdAt > previous.createdAt || (row.createdAt.getTime() === previous.createdAt.getTime() && row.id > previous.id)) byDay.set(key, row);
  }
  return [...byDay.values()];
}

export function loanBalance(loan: { status: string; fundedAmount: number | null; repaymentPlan: unknown; disbursedAt: Date | null; principalAmount: number; totalRepayable: number; amountPaid: number }, weekday: number) {
  if (loan.status === 'PENDING') return loan.fundedAmount ?? 0;
  return ['DISBURSED', 'OVERDUE', 'REPAYMENT_PENDING'].includes(loan.status)
    ? currentLoanQuote(loan, new Date(), weekday)?.dueBalance ?? Math.max(0, loan.totalRepayable - loan.amountPaid) : 0;
}

export function topUpBalance(row: { status: string; fundedAmount: number | null; totalPayable: number; amountPaid: number }) {
  if (row.status === 'PENDING') return row.fundedAmount ?? 0;
  return ['ACTIVE', 'OVERDUE', 'REPAYMENT_PENDING'].includes(row.status) ? Math.max(0, row.totalPayable - row.amountPaid) : 0;
}

export async function loadMemberFinance(db: Prisma.TransactionClient, groupId: string, userId: string) {
  const where = { groupId, userId };
  const [group, member, shares, account, loans, topUps, fines, ledger, interestDebts] = await Promise.all([
    db.group.findUniqueOrThrow({ where: { id: groupId }, select: { meetingDayOfWeek: true, hasPapo: true, mandatoryPapoAmount: true, showMandatoryPapoInBalance: true, shareOutFormula: true } }),
    db.groupMember.findUnique({ where: { groupId_userId: where }, select: { isActive: true } }),
    db.shareRecord.findMany({ where, orderBy: { meetingDate: 'desc' } }),
    db.papoAccount.findUnique({ where: { userId_groupId: where }, select: { mandatoryBalance: true } }),
    db.loan.findMany({ where: { ...where, status: { not: duplicateLoanStatus } }, orderBy: { createdAt: 'desc' } }),
    db.papoTopUp.findMany({ where, orderBy: { createdAt: 'desc' } }),
    db.fineRecord.findMany({ where: { ...where, amount: { gt: 0 } }, orderBy: { createdAt: 'desc' } }),
    db.transaction.findMany({ where: { ...where, type: { in: ['PAPO_INTEREST', 'PAPO_TOPUP_INTEREST_REPAYMENT', 'PAPO_TOPUP_REPAYMENT', 'PAPO_TOPUP_DISBURSEMENT', 'LOAN_INTEREST_REPAYMENT', 'LOAN_REPAYMENT', 'LOAN_DISBURSEMENT'] } }, orderBy: { createdAt: 'desc' } }),
    db.papoInterestDebt.findMany({ where: { ...where, confirmedAt: null }, select: { amount: true, meetingDate: true } }),
  ]);
  if (!member) return null;
  const records = canonicalShares(shares);
  const sharesCount = records.reduce((sum, row) => sum + row.sharesCount, 0);
  const sharesValue = records.reduce((sum, row) => sum + row.amountPaid, 0);
  const socialFundValue = records.reduce((sum, row) => sum + row.socialFundPaid, 0);
  const papoMandatory = group.showMandatoryPapoInBalance
    ? account?.mandatoryBalance ?? (member.isActive && group.hasPapo ? group.mandatoryPapoAmount : 0) : 0;
  const loanDebt = loans.reduce((sum, row) => sum + loanBalance(row, group.meetingDayOfWeek), 0);
  const papoTopUpDebt = topUps.reduce((sum, row) => sum + topUpBalance(row), 0);
  const papoInterestDebt = interestDebts.reduce((sum, row) => sum + row.amount, 0);
  const paidFines = fines.filter(row => row.isPaid).reduce((sum, row) => sum + row.amount, 0);
  const unpaidFines = fines.filter(row => !row.isPaid).reduce((sum, row) => sum + row.amount, 0);
  const weekdayByLoan = new Map(loans.map(loan => [loan.id, (loan.repaymentPlan as RepaymentPlan | null)?.meetingWeekday]));
  const payments = ledger.map(row => ({ id: row.id, date: localDate(row.createdAt), type: row.type, amount: row.amount,
    timing: row.type === 'LOAN_INTEREST_REPAYMENT' ? interestTiming(row, weekdayByLoan.get(row.interestLoanId ?? '') ?? group.meetingDayOfWeek) : null }));
  const interestProfit = payments.filter(row => row.timing === 'ON_TIME').reduce((sum, row) => sum + row.amount, 0);
  const lateInterest = payments.filter(row => row.timing === 'LATE').reduce((sum, row) => sum + row.amount, 0);
  const papoInterestPaid = payments.filter(row => row.type === 'PAPO_INTEREST').reduce((sum, row) => sum + row.amount, 0) +
    topUps.filter(row => row.status !== 'PENDING').reduce((sum, row) => sum + Math.max(0, Math.min(row.amountPaid, row.totalPayable - row.principalAmount)), 0);
  const personalClaims = sharesValue + socialFundValue + papoMandatory + interestProfit + personalPapoRefundCents(Math.round(papoInterestPaid * 100), group.shareOutFormula) / 100;
  const totalDebt = loanDebt + papoTopUpDebt + papoInterestDebt + unpaidFines + papoMandatory;
  return {
    showMandatoryPapo: group.showMandatoryPapoInBalance,
    shareOutFormula: group.shareOutFormula, sharesCount, sharesValue, socialFundValue, papoMandatory, loanDebt, papoTopUpDebt, papoInterestDebt, paidFines, unpaidFines,
    interestProfit, lateInterest, papoInterestPaid, personalClaims, totalDebt, netPersonalClaims: personalClaims - totalDebt,
    shares: records, fines, papoMandatoryBalance: papoMandatory, papoInterestTxs: ledger.filter(row => row.type === 'PAPO_INTEREST'),
    payments, interestDebts, loans: loans.map(row => {
      const quote = currentLoanQuote(row, new Date(), group.meetingDayOfWeek);
      return { id: row.id, principal: row.status === 'PENDING' ? row.fundedAmount ?? 0 : row.principalAmount,
        amountPaid: row.amountPaid, balance: loanBalance(row, group.meetingDayOfWeek),
        status: quote && ['DISBURSED', 'OVERDUE'].includes(row.status) ? (loanPastDue(quote, new Date()) ? 'OVERDUE' : 'DISBURSED') : row.status,
        dueDate: quote ? localDate(quote.secondDue) : row.dueDate && localDate(row.dueDate) };
    }),
    topUps: topUps.map(row => ({ id: row.id, principal: row.status === 'PENDING' ? row.fundedAmount ?? 0 : row.principalAmount,
      amountPaid: row.amountPaid, balance: topUpBalance(row), status: row.status, dueDate: row.dueDate && localDate(row.dueDate) })),
  };
}
