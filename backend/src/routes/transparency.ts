import { z } from 'zod';
import { canonicalShares } from '../lib/memberFinance';
import { currentLoanQuote, type RepaymentPlan } from '../lib/loanRepayment';
import { calculateShareOut, withoutMandatoryPapo, shareOutFormulas, type ShareOutFormula } from '../lib/shareOut';
import { createHash } from 'node:crypto';
import { Router, Response, NextFunction } from 'express';
import { Prisma, PrismaClient } from '@prisma/client';
import { authenticateToken, requirePaidPlan, AuthRequest } from '../middlewares/auth';

const router = Router();
const prisma = new PrismaClient();
const LEADER_ROLES = ['CHAIRPERSON', 'SECRETARY', 'TREASURER'];

type CycleDb = Prisma.TransactionClient;

async function loadCycle(db: CycleDb, groupId: string) {
  const where = { groupId };
  const [group, memberships, shares, papoAccounts, fines, loans, topUps, expenses, transactions, terminations, ruleLogs, papoInterestDebts] = await Promise.all([
    db.group.findUnique({ where: { id: groupId }, select: {
      id: true, name: true, groupType: true, meetingDayOfWeek: true, hasPapo: true, mandatoryPapoAmount: true, showMandatoryPapoInBalance: true,
      shareOutFormula: true, createdAt: true, cycleStartedAt: true, cycleClosedAt: true, historicalMeetingStart: true,
    } }),
    db.groupMember.findMany({ where, include: { user: { select: { fullName: true } } } }),
    db.shareRecord.findMany({ where }),
    db.papoAccount.findMany({ where }),
    db.fineRecord.findMany({ where }),
    db.loan.findMany({ where, include: { approvals: true, acks: true } }),
    db.papoTopUp.findMany({ where }),
    db.groupExpense.findMany({ where }),
    db.transaction.findMany({ where }),
    db.memberTermination.findMany({ where, include: { votes: true } }),
    db.ruleChangeLog.findMany({ where }),
    db.papoInterestDebt.findMany({ where }),
  ]);
  if (!group) return null;
  const weekdayByLoan = new Map(loans.map(loan => [loan.id, (loan.repaymentPlan as RepaymentPlan | null)?.meetingWeekday]));
  const formula = z.enum(shareOutFormulas).parse(group.shareOutFormula);
  const result = calculateShareOut({
    formula,
    meetingDayOfWeek: group.meetingDayOfWeek,
    members: memberships.map(member => ({ userId: member.userId, fullName: member.user.fullName, isActive: member.isActive })),
    shares: canonicalShares(shares), papoAccounts, loans: loans.map(loan => loan.status === 'PENDING' && loan.fundedAmount
      ? { ...loan, status: 'DISBURSED', totalRepayable: loan.fundedAmount }
      : { ...loan, totalRepayable: loan.amountPaid + (currentLoanQuote(loan, new Date(), group.meetingDayOfWeek)?.dueBalance ?? (loan.totalRepayable - loan.amountPaid)) }),
    topUps: topUps.map(t => t.status === 'PENDING' && t.fundedAmount ? { ...t, status: 'ACTIVE', totalPayable: t.fundedAmount } : t),
    mandatoryPapoAmount: group.hasPapo ? group.mandatoryPapoAmount : 0,
    periodicPapo: transactions.filter(row => row.type === 'PAPO_INTEREST'),
    interest: transactions.filter(row => row.type === 'LOAN_INTEREST_REPAYMENT').map(row => ({
      ...row, meetingWeekday: weekdayByLoan.get(row.interestLoanId ?? ''),
    })),
    unpaidPapoInterest: papoInterestDebts.filter(row => !row.confirmedAt),
    unpaidFines: fines.filter(row => !row.isPaid),
    paidFines: fines.filter(row => row.isPaid).reduce((sum, row) => sum + row.amount, 0),
    expenses: expenses.reduce((sum, row) => sum + row.amount, 0),
  });
  return { group, formula, result, records: { memberships, shares, papoAccounts, fines, loans, topUps, expenses, transactions, terminations, ruleLogs, papoInterestDebts } };
}

const supported = (type: string) => ['KIKOBA', 'SHARES', 'VICOBA'].includes(type.trim().toUpperCase());
const previewId = (cycle: NonNullable<Awaited<ReturnType<typeof loadCycle>>>) =>
  createHash('sha256').update(JSON.stringify([cycle.formula, cycle.group.showMandatoryPapoInBalance, cycle.result, cycle.records.loans.map(row => row.id + row.status).sort(), cycle.records.topUps.map(row => row.id + row.status).sort()])).digest('hex');

router.get('/share-out', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { userId, groupId, role } = req.user!;
    const cycle = await prisma.$transaction(tx => loadCycle(tx, groupId), { isolationLevel: 'RepeatableRead', timeout: 25000 });
    if (!cycle) return res.status(404).json({ error: 'Kikundi hakijapatikana.' });
    if (!supported(cycle.group.groupType)) return res.status(400).json({ error: 'Kanuni ya mgawo wa aina hii ya kikundi bado haijapatikana.' });
    const showMandatoryPapo = cycle.group.showMandatoryPapoInBalance;
    const payouts = showMandatoryPapo ? cycle.result.membersPayout : cycle.result.membersPayout.map(withoutMandatoryPapo);
    const myEstimate = payouts.find(member => member.userId === userId) ?? null;
    const needsPapoReview = !showMandatoryPapo && cycle.result.membersPayout.some(member => member.myPapoMandatoryDebt > 0);
    const chair = role === 'CHAIRPERSON';
    res.json({
      ...cycle.result,
      membersPayout: myEstimate ? [myEstimate] : [],
      myEstimate,
      showMandatoryPapo,
      needsPapoReview: chair && needsPapoReview,
      canExportCycles: req.user!.subscriptionAccess === 'ACTIVE',
      calculation: cycle.formula,
      cycleClosedAt: cycle.group.cycleClosedAt,
      closePreview: chair && !cycle.group.cycleClosedAt ? { token: previewId(cycle), members: payouts } : null,
    });
  } catch (error) {
    console.error('Share-out calculation failed', error instanceof Prisma.PrismaClientKnownRequestError ? { code: error.code, column: error.meta?.column, table: error.meta?.table } : error instanceof Error ? error.name : 'Unknown');
    res.status(500).json({ error: 'Imeshindikana kukokotoa mgawo wa mwisho wa mzunguko.' });
  }
});

router.put('/share-out/formula', authenticateToken, async (req: AuthRequest, res: Response) => {
  const { groupId, userId, role } = req.user!;
  if (role !== 'CHAIRPERSON') return res.sendStatus(403);
  const input = z.object({ formula: z.enum(shareOutFormulas) }).safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: 'Chagua aina halali ya mgawo.' });
  const formula: ShareOutFormula = input.data.formula;
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Group" WHERE id = ${groupId} FOR UPDATE`;
    const group = await tx.group.findUniqueOrThrow({ where: { id: groupId }, select: { groupType: true, cycleClosedAt: true, shareOutFormula: true } });
    if (group.cycleClosedAt || !supported(group.groupType)) throw new CycleConflict('Mgawo wa mzunguko huu hauwezi kubadilishwa.');
    if (group.shareOutFormula === formula) return;
    const actor = await tx.user.findUnique({ where: { id: userId }, select: { fullName: true } });
    await tx.group.update({ where: { id: groupId }, data: { shareOutFormula: formula } });
    const labels = { KIKOBA_EQUAL_V1: 'Nusu ya riba ya Papo binafsi', KIKOBA_FULL_POOL_V1: 'Faida kwa usawa', VICOBA_SHARES_V1: 'VICOBA kwa uwiano wa hisa' };
    await tx.ruleChangeLog.create({ data: { groupId, changedBy: actor?.fullName ?? 'Mwenyekiti', summary: 'Aina ya mgawo wa mzunguko imebadilishwa kuwa ' + labels[formula] } });
  }, { timeout: 20000 });
  res.json({ message: 'Aina ya mgawo imehifadhiwa kwa mzunguko huu.' });
});

router.get('/cycles', authenticateToken, async (req: AuthRequest, res) => {
  if (!LEADER_ROLES.includes(req.user!.role)) return res.sendStatus(403);
  const archives = await prisma.cycleArchive.findMany({
    where: { groupId: req.user!.groupId },
    orderBy: { closedAt: 'desc' },
    select: { id: true, startedAt: true, closedAt: true },
  });
  res.json({ archives });
});

router.get('/cycles/:id', authenticateToken, requirePaidPlan, async (req: AuthRequest, res) => {
  if (!LEADER_ROLES.includes(req.user!.role)) return res.sendStatus(403);
  const archive = await prisma.cycleArchive.findFirst({ where: { id: String(req.params.id), groupId: req.user!.groupId } });
  if (!archive) return res.status(404).json({ error: 'Kumbukumbu haikupatikana.' });
  const snapshot = archive.snapshot as unknown as NonNullable<Awaited<ReturnType<typeof loadCycle>>>;
  const group = await prisma.group.findUniqueOrThrow({ where: { id: req.user!.groupId }, select: { showMandatoryPapoInBalance: true } });
  const showMandatoryPapo = group.showMandatoryPapoInBalance;
  const result = showMandatoryPapo ? snapshot.result : { ...snapshot.result, membersPayout: snapshot.result.membersPayout.map(withoutMandatoryPapo) };
  res.json({ id: archive.id, startedAt: archive.startedAt, closedAt: archive.closedAt, groupName: snapshot.group.name,
    calculation: snapshot.formula ?? 'KIKOBA_EQUAL_V1', result, showMandatoryPapo });
});

router.post('/cycles/close', authenticateToken, async (req: AuthRequest, res) => {
  const { groupId, userId, role } = req.user!;
  if (role !== 'CHAIRPERSON') return res.sendStatus(403);
  if (req.body?.confirmed !== true || typeof req.body.token !== 'string') return res.status(400).json({ error: 'Thibitisha kukamilisha marejesho na kutoa mgao.' });
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Group" WHERE id = ${groupId} FOR UPDATE`;
    const cycle = await loadCycle(tx, groupId);
    if (!cycle || !supported(cycle.group.groupType)) throw new CycleConflict('Kikundi hiki hakina kanuni ya mgao.');
    if (cycle.group.cycleClosedAt) throw new CycleConflict('Mzunguko huu tayari umefungwa.');
    if (!cycle.group.showMandatoryPapoInBalance && cycle.result.membersPayout.some(member => member.myPapoMandatoryDebt > 0)) {
      throw new CycleConflict('Onyesha Papo ya lazima kwenye dashboard ili kuhakiki marejesho kabla ya kufunga mzunguko.');
    }
    if ([...cycle.records.loans, ...cycle.records.topUps].some(row => row.status === 'PENDING' && (row.fundedAmount ?? 0) > 0)) {
      throw new CycleConflict('Malizia maombi yaliyopokea fedha kwa sehemu kabla ya kufunga mzunguko.');
    }
    if (cycle.records.papoInterestDebts.some(row => !row.confirmedAt)) throw new CycleConflict('Thibitisha malipo ya madeni yote ya riba ya Papo kabla ya kufunga mzunguko.');
    if (cycle.result.groupPool.unallocatedProfit > 0) throw new CycleConflict('Kuna faida ambayo haijapata wanachama wenye sifa za kugawiwa.');
    if (req.body.token !== previewId(cycle)) throw new CycleConflict('Taarifa za mgao zimebadilika. Pakia upya na uzihakiki.');
    const closedAt = new Date();
    await tx.cycleArchive.create({ data: {
      groupId, closedAt, closedBy: userId,
      startedAt: cycle.group.historicalMeetingStart ?? cycle.group.cycleStartedAt ?? cycle.group.createdAt,
      snapshot: JSON.parse(JSON.stringify(cycle)),
    } });
    await tx.group.update({ where: { id: groupId }, data: { cycleClosedAt: closedAt } });
  }, { timeout: 30000 });
  res.status(201).json({ message: 'Mzunguko umefungwa na ripoti imehifadhiwa.' });
});

router.post('/cycles/restart', authenticateToken, async (req: AuthRequest, res) => {
  const { groupId, role } = req.user!;
  if (role !== 'CHAIRPERSON') return res.sendStatus(403);
  if (req.body?.confirmed !== true) return res.status(400).json({ error: 'Thibitisha kuanzisha mzunguko mpya.' });
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Group" WHERE id = ${groupId} FOR UPDATE`;
    const group = await tx.group.findUnique({ where: { id: groupId }, select: { cycleClosedAt: true, hasPapo: true, mandatoryPapoAmount: true } });
    if (!group?.cycleClosedAt) throw new CycleConflict('Funga mzunguko uliopo kwanza.');
    const where = { groupId };
    const archive = await tx.cycleArchive.findFirst({ where: { groupId, closedAt: group.cycleClosedAt }, select: { id: true } });
    if (!archive) throw new CycleConflict('Kumbukumbu ya mzunguko haijathibitishwa.');
    await tx.group.update({ where: { id: groupId }, data: {
      cycleStartedAt: new Date(), shareOutFormula: 'KIKOBA_EQUAL_V1', cycleClosedAt: null, historicalMeetingStart: null, historicalMeetingWeekday: null,
      loanQueue: Prisma.DbNull,
    } });
    await tx.loanApproval.deleteMany({ where: { loan: where } });
    await tx.loanAnnouncementAck.deleteMany({ where: { loan: where } });
    await tx.terminationVote.deleteMany({ where: { termination: where } });
    await tx.loan.deleteMany({ where });
    await tx.memberTermination.deleteMany({ where });
    await tx.shareRecord.deleteMany({ where });
    await tx.papoInterestDebt.deleteMany({ where });
    await tx.papoAccount.deleteMany({ where });
    if (group.hasPapo && group.mandatoryPapoAmount > 0) {
      const activeMembers = await tx.groupMember.findMany({ where: { groupId, isActive: true }, select: { userId: true } });
      await tx.papoAccount.createMany({ data: activeMembers.map(({ userId }) => ({ groupId, userId, mandatoryBalance: group.mandatoryPapoAmount })) });
    }
    await tx.papoTopUp.deleteMany({ where });
    await tx.fineRecord.deleteMany({ where });
    await tx.transaction.deleteMany({ where });
    await tx.groupExpense.deleteMany({ where });
    await tx.ruleChangeLog.deleteMany({ where });
    await tx.groupMember.updateMany({ where, data: { memberInterestProfit: 0 } });
  }, { timeout: 30000 });
  res.json({ message: 'Mzunguko mpya umeanza.' });
});

class CycleConflict extends Error {}
router.use((error: unknown, _req: AuthRequest, res: Response, next: NextFunction) => {
  if (error instanceof CycleConflict) return res.status(409).json({ error: error.message });
  next(error);
});

// 2. DAFTARI LA UWAZI WA MATUMIZI & MFUKO WA JAMII
router.get('/expenses', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const groupId = req.user!.groupId;
    const expenses = await prisma.groupExpense.findMany({
      where: { groupId },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ expenses });
  } catch {
    res.status(500).json({ error: 'Imeshindikana kupakia daftari la matumizi.' });
  }
});

router.post('/expenses', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { userId, groupId, role } = req.user!;
    if (!LEADER_ROLES.includes(role)) {
      return res.status(403).json({ error: 'Viongozi pekee ndio wanaweza kurekodi matumizi.' });
    }

    const category = String(req.body.category || 'SOCIAL_FUND').toUpperCase();
    const title = String(req.body.title || '').trim();
    const beneficiary = String(req.body.beneficiary || '').trim();
    const amount = Number(req.body.amount);

    if (title.length < 2 || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Weka maelezo ya matumizi na kiasi sahihi.' });
    }

    const recorder = await prisma.user.findUnique({ where: { id: userId }, select: { fullName: true } });

    const expense = await prisma.groupExpense.create({
      data: {
        groupId,
        category,
        title,
        beneficiary: beneficiary || null,
        amount,
        recordedBy: recorder?.fullName || 'Kiongozi',
      },
    });

    res.status(201).json({ message: 'Matumizi yamerekodiwa kwenye daftari la uwazi!', expense });
  } catch {
    res.status(500).json({ error: 'Imeshindikana kurekodi matumizi.' });
  }
});

// 3. KUMBUKUMBU YA MABADILIKO YA SHERIA (KATIBA AUDIT LOG)
router.get('/audit-logs', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const groupId = req.user!.groupId;
    const logs = await prisma.ruleChangeLog.findMany({
      where: { groupId },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    res.json({ logs });
  } catch {
    res.status(500).json({ error: 'Imeshindikana kupakia historia ya katiba.' });
  }
});

export default router;
