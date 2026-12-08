import { canonicalShares, loadMemberFinance, loanBalance, topUpBalance } from '../lib/memberFinance';
import { Prisma } from '@prisma/client';
import { automaticLoanFine, ensureLateLoanFine } from '../lib/lateLoanFine';
import { createHash } from 'node:crypto';
import type { Group } from '@prisma/client';
import { z } from 'zod';
import { lockLoanGroup, LoanConflict } from './loanQueue';
import { mandatoryPapoBalance, outstandingPapoPrincipal } from '../lib/papoPayment';
import { currentLoanQuote, duplicateLoanStatus, RepaymentPlan } from '../lib/loanRepayment';
import historicalMeetings from './historicalMeetings';
import { localDate, meetingDateForWeek, meetingDayEnd, parseMeetingDate } from '../lib/meetingCalendar';
import { interestTiming } from '../lib/loanInterest';
import { Router, Response } from 'express';
import { prisma } from '../lib/prisma';
import { authenticateToken, AuthRequest } from '../middlewares/auth';

const router = Router();
router.use('/historical-meetings', historicalMeetings);
const LEADER_ROLES = ['CHAIRPERSON', 'SECRETARY', 'TREASURER'];

const recordingFields = [
  'shareValue', 'minSharesPerMeeting', 'maxSharesPerMeeting', 'socialFundMin', 'socialFundMax',
  'hasPapo', 'mandatoryPapoAmount', 'papoMeetingInterest', 'latePenalty', 'absentPenalty',
  'noSharePenalty', 'noSocialFundPenalty', 'noPapoInterestPenalty', 'lateTopUpPenalty',
  'lateLoanInterestPenalty', 'disciplinePenalty', 'otherPenalty',
] as const;

function recordingRulesKey(group: Pick<Group, typeof recordingFields[number]>) {
  return createHash('sha256').update(JSON.stringify(recordingFields.map(field => group[field]))).digest('hex');
}

function cashDisbursed(
  ledger: { type: string; amount: number; interestLoanId: string | null; notes: string | null }[],
  legacy: { id: string; principalAmount: number }[],
  type: 'LOAN_DISBURSEMENT' | 'PAPO_TOPUP_DISBURSEMENT',
) {
  const rows = ledger.filter(row => row.type === type);
  const ids = new Set(rows.map(row => row.interestLoanId ?? row.notes));
  return rows.reduce((sum, row) => sum + row.amount, 0) +
    legacy.filter(row => !ids.has(row.id)).reduce((sum, row) => sum + row.principalAmount, 0);
}

// 1. MUHTASARI WA MFUKO MKUU + MUHTASARI WA KIKAO CHA LEO (DASHBOARD)
router.get('/summary', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { userId, groupId } = req.user!;
    const startOfToday = parseMeetingDate(localDate(new Date()))!;

    const [
      group,
      shareRows,
      papoAccounts,
      paidFines,
      unpaidFines,
      allLoans,
      allTopUps,
      interestLedger,
      periodicPapo,
      allExpenses,
      todayTransactions,
      todayPaidFines,
      todayUnpaidFines,
      todayLoansDisbursed,
      todayTopUpsDisbursed,
      todayExpensesAgg,
      myPapoInterestAgg,
      myUnpaidFinesAgg,
      myPapoInterestDebt,
      myPapoAccount,
    ] = await prisma.$transaction([
      prisma.group.findUniqueOrThrow({ where: { id: groupId }, select: { meetingDayOfWeek: true, hasPapo: true, mandatoryPapoAmount: true, showMandatoryPapoInBalance: true } }),
      prisma.shareRecord.findMany({ where: { groupId } }),
      prisma.papoAccount.aggregate({ where: { groupId }, _sum: { mandatoryBalance: true } }),
      prisma.fineRecord.aggregate({ where: { groupId, isPaid: true }, _sum: { amount: true } }),
      prisma.fineRecord.aggregate({ where: { groupId, isPaid: false }, _sum: { amount: true } }),
      prisma.loan.findMany({ where: { groupId, status: { not: duplicateLoanStatus } } }),
      prisma.papoTopUp.findMany({ where: { groupId } }),
      prisma.transaction.findMany({ where: { groupId, type: 'LOAN_INTEREST_REPAYMENT' } }),
      prisma.transaction.aggregate({ where: { groupId, type: 'PAPO_INTEREST' }, _sum: { amount: true } }),
      prisma.groupExpense.aggregate({ where: { groupId }, _sum: { amount: true } }),
      prisma.transaction.findMany({ where: { groupId, createdAt: { gte: startOfToday } } }),
      prisma.fineRecord.aggregate({ where: { groupId, isPaid: true, paidAt: { gte: startOfToday } }, _sum: { amount: true } }),
      prisma.fineRecord.aggregate({ where: { groupId, isPaid: false, createdAt: { gte: startOfToday } }, _sum: { amount: true } }),
      prisma.loan.findMany({ where: { groupId, status: { not: duplicateLoanStatus }, fundedAmount: null, disbursedAt: { gte: startOfToday } }, select: { id: true, principalAmount: true } }),
      prisma.papoTopUp.findMany({ where: { groupId, fundedAmount: null, status: { in: ['ACTIVE', 'OVERDUE', 'REPAYMENT_PENDING', 'PAID'] }, createdAt: { gte: startOfToday } }, select: { id: true, principalAmount: true } }),
      prisma.groupExpense.aggregate({ where: { groupId, createdAt: { gte: startOfToday } }, _sum: { amount: true } }),
      prisma.transaction.aggregate({ where: { groupId, userId, type: 'PAPO_INTEREST' }, _sum: { amount: true } }),
      prisma.fineRecord.aggregate({ where: { groupId, userId, isPaid: false }, _sum: { amount: true } }),
      prisma.papoInterestDebt.aggregate({ where: { groupId, userId, confirmedAt: null }, _sum: { amount: true } }),
      prisma.papoAccount.findUnique({ where: { userId_groupId: { userId, groupId } } }),
    ], { isolationLevel: 'RepeatableRead' });

    const groupShares = canonicalShares(shareRows);
    const myShares = groupShares.filter(row => row.userId === userId);
    const todayShares = groupShares.filter(row => row.meetingDate >= startOfToday);
    const sumShares = (rows: typeof groupShares, key: 'amountPaid' | 'sharesCount' | 'socialFundPaid') =>
      rows.reduce((sum, row) => sum + row[key], 0);
    const totalSharesValue = sumShares(groupShares, 'amountPaid');
    const totalSocialFund = sumShares(groupShares, 'socialFundPaid');
    const totalPapoMandatory = group.showMandatoryPapoInBalance ? papoAccounts._sum.mandatoryBalance ?? 0 : 0;
    const totalPaidFines = paidFines._sum.amount || 0;
    const totalUnpaidFines = unpaidFines._sum.amount || 0;
    const totalGroupExpenses = allExpenses._sum.amount || 0;

    const weekdayByLoan = new Map(allLoans.map(loan => [loan.id, (loan.repaymentPlan as RepaymentPlan | null)?.meetingWeekday]));
    const memberShareableLoanProfit = interestLedger.filter(row => interestTiming(row, weekdayByLoan.get(row.interestLoanId ?? '') ?? group.meetingDayOfWeek) === 'ON_TIME').reduce((sum, row) => sum + row.amount, 0);
    let totalLoanInterestCollected = 0;
    let loansPrincipalOut = 0;

    for (const l of allLoans) {
      if (l.status === 'PENDING') { loansPrincipalOut += l.fundedAmount ?? 0; continue; }
      const modern = currentLoanQuote(l, startOfToday, group.meetingDayOfWeek);
      if (modern) {
        const plan = l.repaymentPlan as RepaymentPlan;
        totalLoanInterestCollected += Math.max(0, l.amountPaid - plan.principalPaid);
        if (['DISBURSED', 'OVERDUE', 'REPAYMENT_PENDING'].includes(l.status)) loansPrincipalOut += modern.principalRemaining;
        continue;
      }
      const interestPortion = Math.max(0, (l.totalRepayable || 0) - (l.principalAmount || 0));
      totalLoanInterestCollected += Math.min(interestPortion, l.amountPaid || 0);
      if (['DISBURSED', 'OVERDUE', 'REPAYMENT_PENDING'].includes(l.status)) {
        loansPrincipalOut += Math.max(0, (l.principalAmount || 0) - Math.max(0, (l.amountPaid || 0) - interestPortion));
      }
    }

    const groupRetainedLoanProfit = interestLedger.filter(row => interestTiming(row, weekdayByLoan.get(row.interestLoanId ?? '') ?? group.meetingDayOfWeek) === 'LATE').reduce((sum, row) => sum + row.amount, 0);

    let papoInterestCollected = periodicPapo._sum.amount ?? 0;
    let papoTopUpOut = 0;
    for (const t of allTopUps) {
      if (t.status === 'PENDING') { papoTopUpOut += t.fundedAmount ?? 0; continue; }
      const interestPart = Math.max(0, (t.totalPayable || 0) - (t.principalAmount || 0));
      papoInterestCollected += Math.min(interestPart, t.amountPaid || 0);
      if (['ACTIVE', 'OVERDUE', 'REPAYMENT_PENDING'].includes(t.status)) {
        papoTopUpOut += Math.max(0, (t.principalAmount || 0) - Math.max(0, (t.amountPaid || 0) - interestPart));
      }
    }

    const myLoansDebt = allLoans.filter(row => row.userId === userId).reduce((sum, row) => sum + loanBalance(row, group.meetingDayOfWeek), 0);
    const myPapoTopUps = allTopUps.filter(row => row.userId === userId);
    const myPapoTopUpDebt = myPapoTopUps.reduce((sum, row) => sum + topUpBalance(row), 0);
    const tShares = sumShares(todayShares, 'amountPaid');
    const tSocial = sumShares(todayShares, 'socialFundPaid');
    const tPapoInterest = todayTransactions.filter((tx) => tx.type === 'PAPO_INTEREST').reduce((s, tx) => s + tx.amount, 0);
    const tTopUpRepaid = todayTransactions.filter((tx) => tx.type === 'PAPO_TOPUP_REPAYMENT').reduce((s, tx) => s + tx.amount, 0);
    const tPapoTopUpInterestRepaid = todayTransactions.filter(row => row.type === 'PAPO_TOPUP_INTEREST_REPAYMENT').reduce((sum, row) => sum + row.amount, 0);
    const tLoanInterestRepaid = todayTransactions.filter((tx) => tx.type === 'LOAN_INTEREST_REPAYMENT').reduce((s, tx) => s + tx.amount, 0);
    const tLoanPrincipalRepaid = todayTransactions.filter((tx) => tx.type === 'LOAN_REPAYMENT').reduce((s, tx) => s + tx.amount, 0);
    const tPaidFines = todayPaidFines._sum.amount || 0;
    const tUnpaidFines = todayUnpaidFines._sum.amount || 0;

    const tLoansLentToday = cashDisbursed(todayTransactions, todayLoansDisbursed, 'LOAN_DISBURSEMENT');
    const tPapoLentToday = cashDisbursed(todayTransactions, todayTopUpsDisbursed, 'PAPO_TOPUP_DISBURSEMENT');
    const tExpensesToday = todayExpensesAgg._sum.amount || 0;

    const tTotalIn = tShares + tSocial + tPapoInterest + tTopUpRepaid + tPapoTopUpInterestRepaid + tLoanInterestRepaid + tLoanPrincipalRepaid + tPaidFines;
    const tTotalOut = tLoansLentToday + tPapoLentToday + tExpensesToday;

    const totalGroupBalance = (
      totalSharesValue +
        totalSocialFund +
        totalPapoMandatory +
        totalPaidFines +
        totalLoanInterestCollected +
        papoInterestCollected -
        totalGroupExpenses
    );
    const myMandatoryPapoDebt = group.showMandatoryPapoInBalance
      ? myPapoAccount?.mandatoryBalance ?? (group.hasPapo ? group.mandatoryPapoAmount : 0) : 0;
    const totalLoansOut = loansPrincipalOut + papoTopUpOut;
    const mandatoryPapo = mandatoryPapoBalance(totalGroupBalance, loansPrincipalOut, papoTopUpOut, totalPapoMandatory);

    res.json({
      totalGroupBalance,
      cashInHand: mandatoryPapo.cashAvailable,
      loansPrincipalOut,
      moneyOutside: totalLoansOut + totalPapoMandatory,
      mandatoryPapo,
      showMandatoryPapo: group.showMandatoryPapoInBalance,
      totalLoansOut,
      mySharesValue: sumShares(myShares, 'amountPaid'),
      mySharesCount: sumShares(myShares, 'sharesCount'),
      mySocialFundValue: sumShares(myShares, 'socialFundPaid'),
      myPapoInterestPaid: (myPapoInterestAgg._sum.amount ?? 0) + myPapoTopUps.reduce((sum, row) =>
        sum + (row.status === 'PENDING' ? 0 : Math.max(0, Math.min(row.amountPaid, row.totalPayable - row.principalAmount))), 0),
      myLoansDebt, myPapoInterestDebt: myPapoInterestDebt._sum.amount ?? 0,
      myMandatoryPapoDebt,
      myTotalDebt: myMandatoryPapoDebt + myLoansDebt + myPapoTopUpDebt + (myPapoInterestDebt._sum.amount ?? 0) + (myUnpaidFinesAgg._sum.amount ?? 0),
      myPapoTopUpDebt,
      myUnpaidFinesDebt: myUnpaidFinesAgg._sum.amount || 0,
      breakdown: {
        totalSharesValue,
        totalPapoMandatory,
        totalSocialFund,
        memberShareableLoanProfit,
        groupRetainedLoanProfit,
        unclassifiedLoanInterest: Math.max(0, totalLoanInterestCollected - memberShareableLoanProfit - groupRetainedLoanProfit),
        papoInterestCollected,
        totalPaidFines,
        totalUnpaidFines,
        totalGroupExpenses,
      },
      optionalPapoOutstanding: papoTopUpOut,
      todaySummary: {
        date: localDate(startOfToday),
        sharesCollected: tShares,
        papoCollected: tPapoInterest + tPapoTopUpInterestRepaid,
        socialCollected: tSocial,
        topUpRepaid: tTopUpRepaid,
        loanInterestRepaid: tLoanInterestRepaid,
        loanPrincipalRepaid: tLoanPrincipalRepaid,
        paidFines: tPaidFines,
        unpaidFines: tUnpaidFines,
        loansLentToday: tLoansLentToday,
        papoLentToday: tPapoLentToday,
        expensesToday: tExpensesToday,
        cashInHandToday: tTotalIn - tTotalOut,
      },
    });
  } catch {
    res.status(500).json({ error: 'Imeshindikana kupakia muhtasari.' });
  }
});
router.get('/meeting-lookup', authenticateToken, async (req: AuthRequest, res: Response) => {
  const { groupId, userId, role } = req.user!;
  try {
    const dateText = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const weekText = typeof req.query.week === 'string' ? req.query.week.trim() : '';
    if (Boolean(dateText) === Boolean(weekText) || (weekText && !/^[1-9][0-9]{0,2}$/.test(weekText))) {
      return res.status(400).json({ error: 'Weka tarehe au namba ya juma.' });
    }
    const group = await prisma.group.findUniqueOrThrow({
      where: { id: groupId },
      select: { historicalMeetingStart: true, historicalMeetingWeekday: true, cycleStartedAt: true, createdAt: true, meetingDayOfWeek: true, cycleClosedAt: true },
    });
    const start = parseMeetingDate(localDate(group.historicalMeetingStart ?? group.cycleStartedAt ?? group.createdAt))!;
    const weekday = group.historicalMeetingWeekday ?? group.meetingDayOfWeek;
    const today = parseMeetingDate(localDate(new Date()))!;
    const date = dateText ? parseMeetingDate(dateText) : meetingDateForWeek(start, weekday, Number(weekText));
    if (!date || date < start || date > today) return res.status(404).json({ error: 'Tarehe au juma hilo halipo ndani ya mzunguko ulio wazi.' });
    const first = meetingDateForWeek(start, weekday, 1);
    const daysFromFirst = first ? (date.getTime() - first.getTime()) / 86400000 : -1;
    const week = daysFromFirst >= 0 && daysFromFirst % 7 === 0 ? daysFromFirst / 7 + 1 : null;
    const window = { gte: date, lt: meetingDayEnd(date) };
    const [rawShares, fines, ledger, expenses, oldLoans, oldPapo] = await prisma.$transaction([
      prisma.shareRecord.findMany({ where: { groupId, meetingDate: window }, select: { id: true, createdAt: true, meetingDate: true, userId: true, sharesCount: true, amountPaid: true, socialFundPaid: true, user: { select: { fullName: true } } } }),
      prisma.fineRecord.findMany({ where: { groupId, OR: [{ paidAt: window }, { createdAt: window }] }, select: { amount: true, isPaid: true, paidAt: true, createdAt: true } }),
      prisma.transaction.findMany({ where: { groupId, createdAt: window }, select: { type: true, amount: true, interestLoanId: true, notes: true, userId: true, user: { select: { fullName: true } } } }),
      prisma.groupExpense.aggregate({ where: { groupId, createdAt: window }, _sum: { amount: true }, _count: true }),
      prisma.loan.findMany({ where: { groupId, status: { not: duplicateLoanStatus }, fundedAmount: null, disbursedAt: window }, select: { id: true, principalAmount: true } }),
      prisma.papoTopUp.findMany({ where: { groupId, fundedAmount: null, status: { in: ['ACTIVE','OVERDUE','REPAYMENT_PENDING','PAID'] }, createdAt: window }, select: { id: true, principalAmount: true } }),
    ]);
    const shares = canonicalShares(rawShares);
    const sum = (types: string[]) => ledger.filter(row => types.includes(row.type)).reduce((total, row) => total + row.amount, 0);
    const memberRows = new Map(shares.map(({ user, userId: id, sharesCount, amountPaid, socialFundPaid }) =>
      [id, { id, fullName: user.fullName, sharesCount, amountPaid, socialFundPaid, papoInterest: 0 }]));
    for (const row of ledger) {
      if (!['PAPO_INTEREST', 'PAPO_TOPUP_INTEREST_REPAYMENT'].includes(row.type)) continue;
      const entry = memberRows.get(row.userId) ?? { id: row.userId, fullName: row.user.fullName, sharesCount: 0, amountPaid: 0, socialFundPaid: 0, papoInterest: 0 };
      entry.papoInterest += row.amount;
      memberRows.set(row.userId, entry);
    }
    res.json({
      date: localDate(date), week,
      canEdit: role === 'CHAIRPERSON' && !group.cycleClosedAt && date < today &&
        Boolean(shares.length || ledger.some(row => ['LOAN_REPAYMENT', 'LOAN_INTEREST_REPAYMENT', 'LOAN_MISSED'].includes(row.type)) || fines.some(row => row.createdAt >= date && row.createdAt < window.lt) || (group.historicalMeetingStart && week !== null)),
      hasRecords: Boolean(shares.length || fines.length || ledger.length || expenses._count || oldLoans.length || oldPapo.length),
      membersRecorded: new Set(shares.map(row => row.userId)).size,
      shares: shares.reduce((total, row) => total + row.amountPaid, 0),
      social: shares.reduce((total, row) => total + row.socialFundPaid, 0),
      papoInterest: sum(['PAPO_INTEREST','PAPO_TOPUP_INTEREST_REPAYMENT']),
      papoRepaid: sum(['PAPO_TOPUP_REPAYMENT']),
      papoIssued: cashDisbursed(ledger, oldPapo, 'PAPO_TOPUP_DISBURSEMENT'),
      loanIssued: cashDisbursed(ledger, oldLoans, 'LOAN_DISBURSEMENT'),
      loanPrincipalRepaid: sum(['LOAN_REPAYMENT']), loanInterestRepaid: sum(['LOAN_INTEREST_REPAYMENT']),
      paidFines: fines.filter(row => row.isPaid && row.paidAt && row.paidAt >= date && row.paidAt < window.lt).reduce((total, row) => total + row.amount, 0),
      unpaidFines: fines.filter(row => !row.isPaid).reduce((total, row) => total + row.amount, 0),
      expenses: expenses._sum.amount ?? 0,
      memberEntries: [...memberRows.values()].filter(row => LEADER_ROLES.includes(role) || row.id === userId),
    });
  } catch (error) {
    console.error('Meeting lookup failed', error instanceof Error ? error.name : 'Unknown');
    res.status(500).json({ error: 'Imeshindikana kupakia kikao. Jaribu tena.' });
  }
});

// 2. DATA YA KIKAO & HISTORIA KAMILI YA KILA MKUTANO WA MWANACHAMA
router.get('/session-data', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { userId, groupId, role } = req.user!;
    const isLeader = LEADER_ROLES.includes(role);
    const startOfToday = parseMeetingDate(localDate(new Date()))!;

    const [
      group,
      memberFinance,
      membersList,
      allPapoAccs,
      activeTopUps,
      todayShares,
      todayFines,
      todayTxs,
    ] = await Promise.all([
      prisma.group.findUnique({ where: { id: groupId } }),
      prisma.$transaction(tx => loadMemberFinance(tx, groupId, userId), { isolationLevel: 'RepeatableRead', timeout: 20000 }),
      isLeader
        ? prisma.groupMember.findMany({
            where: { groupId, isActive: true },
            include: { user: { select: { id: true, fullName: true, phone: true } } },
            orderBy: { joinedAt: 'asc' },
          })
        : Promise.resolve([]),
      isLeader ? prisma.papoAccount.findMany({ where: { groupId } }) : Promise.resolve([]),
      isLeader ? prisma.papoTopUp.findMany({ where: { groupId, status: { in: ['ACTIVE', 'OVERDUE', 'REPAYMENT_PENDING'] } } }) : Promise.resolve([]),
      isLeader ? prisma.shareRecord.findMany({ where: { groupId, meetingDate: { gte: startOfToday } } }) : Promise.resolve([]),
      isLeader ? prisma.fineRecord.findMany({ where: { groupId, createdAt: { gte: startOfToday } } }) : Promise.resolve([]),
      isLeader ? prisma.transaction.findMany({ where: { groupId, type: 'PAPO_INTEREST', createdAt: { gte: startOfToday } } }) : Promise.resolve([]),
    ]);

    if (!group) return res.status(404).json({ error: 'Kikoba hakijapatikana.' });

    const now = new Date();
    const start = group.historicalMeetingStart ?? group.cycleStartedAt ?? group.createdAt;
    const msPerWeek = 7 * 24 * 60 * 60 * 1000;
    const currentWeek = Math.max(1, Math.floor((now.getTime() - start.getTime()) / msPerWeek) + 1);
    const totalWeeks = Math.max(currentWeek, Math.round((group.cycleMonths || 12) * 4.33));
    const remainingWeeks = Math.max(0, totalWeeks - currentWeek);

    const fineCatalog = [
      { key: 'LATE', label: 'Kuchelewa Kikaoni', amount: group.latePenalty },
      { key: 'ABSENT', label: 'Kutofika Kikaoni', amount: group.absentPenalty },
      { key: 'NO_SHARE', label: 'Kutonunua Hisa', amount: group.noSharePenalty },
      { key: 'NO_SOCIAL', label: 'Kutotoa Mfuko wa Jamii', amount: group.noSocialFundPenalty },
      { key: 'NO_PAPO_INT', label: 'Kutotoa Riba ya Papo', amount: group.noPapoInterestPenalty },
      { key: 'LATE_TOPUP', label: 'Kuchelewesha Papo ya Hiari', amount: group.lateTopUpPenalty },
      { key: 'LATE_LOAN_INT', label: 'Kuchelewesha Riba ya Mkopo', amount: group.lateLoanInterestPenalty },
      { key: 'DISCIPLINE', label: 'Utovu wa Nidhamu', amount: group.disciplinePenalty },
      { key: 'OTHER', label: 'Faini Nyinginezo', amount: group.otherPenalty },
    ];

    const canonicalToday = canonicalShares(todayShares);
    const formattedMembers = membersList.map((m) => {
      const mId = m.user.id;
      const papoAcc = allPapoAccs.find((p) => p.userId === mId);
      const mandatoryBal = group.hasPapo ? (papoAcc?.mandatoryBalance ?? group.mandatoryPapoAmount) : 0;
      const activeTopUpBal = activeTopUps.filter((t) => t.userId === mId).reduce((s, t) => s + outstandingPapoPrincipal(t), 0);
      const totalPapoInterestDue = group.hasPapo ? Math.round(((mandatoryBal + activeTopUpBal) * (group.papoMeetingInterest || 0)) / 100) : 0;

      const userTodayShare = canonicalToday.find((s) => s.userId === mId);
      const userTodayFines = todayFines.filter((f) => f.userId === mId && f.category !== automaticLoanFine);
      const userTodayPapoTx = todayTxs.find((tx) => tx.userId === mId && tx.notes === 'Riba ya Papo kikaoni');
      const recordedToday = Boolean(userTodayShare || userTodayFines.length > 0 || userTodayPapoTx);

      return {
        userId: mId,
        fullName: m.user.fullName,
        phone: m.user.phone,
        role: m.role,
        totalPapoInterestDue,
        recordedToday,
        todayRecord: recordedToday
          ? {
              id: userTodayShare?.id ?? null,
              sharesCount: userTodayShare?.sharesCount ?? 0,
              amountPaid: userTodayShare?.amountPaid ?? 0,
              socialFundPaid: userTodayShare?.socialFundPaid ?? 0,
              papoInterestPaid: userTodayPapoTx?.amount ?? 0,
              fineKeys: userTodayFines.map((f) => f.category),
              finesPaidAmount: userTodayFines.filter((f) => f.isPaid).reduce((s, f) => s + f.amount, 0),
              markFinesPaid: userTodayFines.length > 0 ? userTodayFines.every((f) => f.isPaid) : true,
            }
          : null,
      };
    });

    res.json({
      cycleInfo: { rulesKey: recordingRulesKey(group), cycleKey: (group.cycleStartedAt ?? group.createdAt).toISOString(), todayDate: now.toISOString(), currentWeek, totalWeeks, remainingWeeks },
      rules: {
        shareValue: group.shareValue,
        minSharesPerMeeting: group.minSharesPerMeeting,
        maxSharesPerMeeting: group.maxSharesPerMeeting,
        socialFundMin: group.socialFundMin,
        socialFundMax: group.socialFundMax,
        hasPapo: group.hasPapo,
        papoMeetingInterest: group.papoMeetingInterest,
        fineCatalog,
      },
      myHistory: memberFinance,
      members: formattedMembers,
    });
  } catch {
    res.status(500).json({ error: 'Imeshindikana kupakia taarifa za kikao.' });
  }
});

// 3. KUREKODI AU KU-EDIT MUAMALA WA KIKAO CHA LEO
router.post('/record-meeting', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { groupId, role } = req.user!;
    if (!LEADER_ROLES.includes(role)) return res.status(403).json({ error: 'Viongozi pekee.' });

    const sync = z.object({ id: z.string().uuid(), day: z.string(), cycleKey: z.iso.datetime(), expectedRecordId: z.string().uuid().nullable(), rulesKey: z.string().regex(/^[a-f0-9]{64}$/).optional(), expectedPapoDue: z.number().min(0).optional() }).safeParse(req.body.sync);
    if (req.body.sync !== undefined && !sync.success) return res.status(400).json({ error: 'Taarifa za usawazishaji si halali.' });
    const submission = sync.success ? sync.data : null;

    const targetUserId = String(req.body.targetUserId || '');
    const selectedFineKeys: string[] = Array.isArray(req.body.selectedFineKeys) ? [...new Set<string>(req.body.selectedFineKeys)] : [];
    const sharesCount = selectedFineKeys.includes('NO_SHARE') ? 0 : Number(req.body.sharesCount || 0);
    const socialFundPaid = selectedFineKeys.includes('NO_SOCIAL') ? 0 : Number(req.body.socialFundPaid || 0);
    const papoInterestPaid = selectedFineKeys.includes('NO_PAPO_INT') ? 0 : Number(req.body.papoInterestPaid || 0);
    const markFinesPaid = Boolean(req.body.markFinesPaid);

    const group = await prisma.group.findUnique({ where: { id: groupId } });
    if (!group) return res.status(404).json({ error: 'Kikoba hakijapatikana.' });

    const fineMap: Record<string, { label: string; amount: number }> = {
      LATE: { label: 'Kuchelewa Kikaoni', amount: group.latePenalty },
      ABSENT: { label: 'Kutofika Kikaoni', amount: group.absentPenalty },
      NO_SHARE: { label: 'Kutonunua Hisa', amount: group.noSharePenalty },
      NO_SOCIAL: { label: 'Kutotoa Mfuko wa Jamii', amount: group.noSocialFundPenalty },
      NO_PAPO_INT: { label: 'Kutotoa Riba ya Papo', amount: group.noPapoInterestPenalty },
      LATE_TOPUP: { label: 'Kuchelewesha Papo ya Hiari', amount: group.lateTopUpPenalty },
      LATE_LOAN_INT: { label: 'Kuchelewesha Riba ya Mkopo', amount: group.lateLoanInterestPenalty },
      DISCIPLINE: { label: 'Utovu wa Nidhamu', amount: group.disciplinePenalty },
      OTHER: { label: 'Faini Nyinginezo', amount: group.otherPenalty },
    };

    if (!Number.isInteger(sharesCount) || sharesCount < 0 || ![socialFundPaid, papoInterestPaid].every(amount => Number.isFinite(amount) && amount >= 0)) {
      return res.status(400).json({ error: 'Weka idadi halali ya hisa na michango isiyo hasi.' });
    }
    const amountPaid = sharesCount * group.shareValue;
    const now = new Date();
    const today = parseMeetingDate(localDate(now))!;
    const meetingDate = submission ? parseMeetingDate(submission.day) : now;
    if (!meetingDate || (submission && meetingDate > today)) {
      return res.status(409).json({ error: 'Tarehe ya kikao si halali au iko mbele ya leo.' });
    }
    const day = { gte: parseMeetingDate(localDate(meetingDate))!, lt: meetingDayEnd(parseMeetingDate(localDate(meetingDate))!) };

    const recorded = await prisma.$transaction(async (tx) => {
      await lockLoanGroup(tx, groupId);
      const settings = await tx.group.findUniqueOrThrow({ where: { id: groupId } });
      if (settings.cycleClosedAt) throw new LoanConflict('Mzunguko umefungwa.');
      const membership = await tx.groupMember.findUnique({
        where: { groupId_userId: { groupId, userId: targetUserId } }, select: { isActive: true },
      });
      if (!membership?.isActive) return false;
      if (submission) {
        const cycleStart = settings.cycleStartedAt ?? settings.createdAt;
        if (cycleStart.toISOString() !== submission.cycleKey || localDate(meetingDate) < localDate(cycleStart)) {
          throw new LoanConflict('Rekodi ni ya mzunguko tofauti.');
        }
        const receipt = await tx.transaction.findFirst({ where: { id: submission.id, groupId, userId: targetUserId, type: 'MEETING_SYNC' }, select: { id: true } });
        if (receipt) return true;
        if (recordingRulesKey(settings) !== (submission.rulesKey ?? recordingRulesKey(group))) {
          throw new LoanConflict('Viwango vya kikundi vimebadilika. Hakiki kiasi kabla ya kuingiza tena.');
        }
        const records = await tx.shareRecord.findMany({ where: { groupId, userId: targetUserId, meetingDate: day }, select: { id: true }, take: 2 });
        if (records.length > 1 || (records[0]?.id ?? null) !== submission.expectedRecordId) throw new LoanConflict('Rekodi hiyo imebadilishwa. Hakiki kikao kabla ya kuingiza tena.');
      }
      const debtKey = { groupId, userId: targetUserId, meetingDate: day.gte };
      const debt = await tx.papoInterestDebt.findUnique({ where: { groupId_userId_meetingDate: debtKey } });
      if (papoInterestPaid > 0) {
        if (debt?.requestId) throw new LoanConflict('Malipo ya deni hili yashughulikiwe kwenye Mfuko wa Papo.');
        if (debt) await tx.papoInterestDebt.delete({ where: { id: debt.id } });
      } else if (settings.hasPapo && !debt) {
        const [account, topUps] = await Promise.all([
          tx.papoAccount.findUnique({ where: { userId_groupId: { userId: targetUserId, groupId } } }),
          tx.papoTopUp.findMany({ where: { groupId, userId: targetUserId, status: { in: ['ACTIVE', 'OVERDUE', 'REPAYMENT_PENDING'] } } }),
        ]);
        const capital = (account?.mandatoryBalance || settings.mandatoryPapoAmount) + topUps.reduce((sum, row) => sum + outstandingPapoPrincipal(row), 0);
        const amount = Math.round(capital * settings.papoMeetingInterest / 100);
        if (submission?.expectedPapoDue !== undefined && amount !== submission.expectedPapoDue) {
          throw new LoanConflict('Riba ya Papo inayodaiwa imebadilika. Hakiki kiasi kabla ya kuingiza tena.');
        }
        if (amount > 0) await tx.papoInterestDebt.create({ data: { ...debtKey, amount } });
      }
      await tx.shareRecord.deleteMany({ where: { groupId, userId: targetUserId, meetingDate: day } });
      await tx.transaction.deleteMany({ where: { groupId, userId: targetUserId, type: 'PAPO_INTEREST', notes: 'Riba ya Papo kikaoni', createdAt: day } });
      await tx.fineRecord.deleteMany({ where: { groupId, userId: targetUserId, createdAt: day, category: { not: automaticLoanFine } } });
      let hasAutomaticLoanFine = false;
      if (settings.lateLoanInterestPenalty > 0 && day.gte.getTime() === today.getTime()) {
        const loans = await tx.loan.findMany({ where: {
          groupId, userId: targetUserId, status: { in: ['DISBURSED', 'OVERDUE'] },
          repaymentPlan: { not: Prisma.DbNull }, disbursedAt: { not: null },
        } });
        for (const loan of loans) {
          const quote = currentLoanQuote(loan, meetingDate, settings.meetingDayOfWeek);
          if (!quote) continue;
          if (quote.firstInterest > 0 && await ensureLateLoanFine(tx, loan, quote.firstDue, meetingDate, settings.lateLoanInterestPenalty)) hasAutomaticLoanFine = true;
          if ((quote.principalRemaining > 0 || quote.secondInterest > 0) &&
              await ensureLateLoanFine(tx, loan, quote.secondDue, meetingDate, settings.lateLoanInterestPenalty)) hasAutomaticLoanFine = true;
        }
      }

      await tx.shareRecord.create({
        data: { groupId, userId: targetUserId, sharesCount, amountPaid, socialFundPaid, meetingDate },
      });

      if (papoInterestPaid > 0) {
        await tx.transaction.create({
          data: { groupId, userId: targetUserId, type: 'PAPO_INTEREST', amount: papoInterestPaid, notes: 'Riba ya Papo kikaoni', createdAt: meetingDate },
        });
      }

      for (const fKey of selectedFineKeys) {
        if (fKey === 'LATE_LOAN_INT' && hasAutomaticLoanFine) continue;
        const fineInfo = fineMap[fKey];
        if (fineInfo && fineInfo.amount > 0) {
          await tx.fineRecord.create({
            data: {
              groupId,
              userId: targetUserId,
              category: fKey,
              reason: fineInfo.label,
              amount: fineInfo.amount,
              isPaid: markFinesPaid,
              smsNoticeAt: new Date(),
              createdAt: meetingDate,
              paidAt: markFinesPaid ? meetingDate : null,
            },
          });
        }
      }
      if (submission) await tx.transaction.create({ data: {
        id: submission.id, groupId, userId: targetUserId, type: 'MEETING_SYNC', amount: 0, createdAt: meetingDate,
      } });
      return true;
    }, { timeout: 25000 });
    if (!recorded) return res.status(409).json({ error: 'Mwanachama huyu si hai kwenye kikundi hiki.' });

    res.status(201).json({ message: 'Taarifa za kikao zimehifadhiwa!' });
  } catch (error) {
    if (error instanceof LoanConflict) return res.status(409).json({ error: error.message });
    console.error('Meeting record failed', error instanceof Error ? { name: error.name, code: 'code' in error ? error.code : undefined } : 'Unknown');
    res.status(500).json({ error: 'Imeshindikana kurekodi muamala.' });
  }
});

export default router;
