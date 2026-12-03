import { historicalInterestPrefix, unpaidInterestInstallments } from './loanInterest';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { blankRepaymentPlan, calendarLoanDue, loanPastDue, quotePayment, repaymentQuote, RepaymentPlan } from './loanRepayment';
import { localDate, meetingDayEnd } from './meetingCalendar';
import { papoPayment } from './papoPayment';

const kind = z.enum(['LOAN_OUT','LOAN_IN','LOAN_INTEREST','LOAN_MISSED','PAPO_OUT','PAPO_IN','PAPO_INTEREST','EXPENSE','FINE_PAID']);
export const historicalEventInput = z.object({
  kind, userId: z.string().min(1), debtId: z.string().optional(),
  amount: z.number().min(0).max(1_000_000_000).refine(n => Math.round(n * 100) / 100 === n),
  reference: z.string().trim().max(100).default(''),
  requestId: z.string().uuid().optional(), timing: z.enum(['ON_TIME','LATE']).optional(), title: z.string().trim().max(150).optional(), includeSecond: z.boolean().optional(),
}).refine(event => event.kind === 'LOAN_INTEREST'
  ? Boolean(event.requestId && event.timing && event.amount > 0)
  : Boolean(event.reference && !event.reference.toLowerCase().startsWith(historicalInterestPrefix)));
export class HistoricalConflict extends Error {}
export const historicalTypes = ['LOAN_DISBURSEMENT', 'LOAN_REPAYMENT', 'LOAN_INTEREST_REPAYMENT', 'LOAN_MISSED', 'PAPO_TOPUP_DISBURSEMENT', 'PAPO_TOPUP_REPAYMENT', 'PAPO_TOPUP_INTEREST_REPAYMENT', 'PAPO_INTEREST', 'HISTORICAL_EXPENSE', 'HISTORICAL_FINE'] as const;

export async function saveHistoricalEvent(tx: Prisma.TransactionClient, groupId: string, date: Date, event: z.infer<typeof historicalEventInput>) {
  const { kind, userId, amount, debtId } = event;
  const manualInterest = kind === 'LOAN_INTEREST';
  const reference = manualInterest ? historicalInterestPrefix + event.timing + ':' + event.requestId : event.reference;
  const id = createHash('sha256').update(JSON.stringify([groupId, date.toISOString(), reference.toLowerCase()])).digest('hex');
  if (manualInterest) {
    const previous = await tx.transaction.findMany({ where: {
      groupId, type: 'LOAN_INTEREST_REPAYMENT',
      notes: { startsWith: historicalInterestPrefix, endsWith: ':' + event.requestId },
    }, select: { interestLoanId: true, userId: true, notes: true, createdAt: true, amount: true } });
    if (previous.length) {
      const same = previous.every(row => row.interestLoanId === debtId && row.userId === userId &&
        row.notes === reference && row.createdAt.getTime() === date.getTime());
      if (same && previous.reduce((sum, row) => sum + Math.round(row.amount * 100), 0) === Math.round(amount * 100)) return;
      throw new HistoricalConflict('Malipo ya ombi hili tayari yamehifadhiwa. Pakia tena taarifa za kikao.');
    }
  } else if (await tx.transaction.findUnique({ where: { id }, select: { id: true } })) {
    throw new HistoricalConflict('Rejea hii tayari imetumika kwenye kikao hiki.');
  }
  const group = await tx.group.findUniqueOrThrow({ where: { id: groupId } });
  const member = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId, userId } } });
  if (!member || member.removedAt) throw new HistoricalConflict('Mwanachama hayupo kwenye kikundi.');
  if (kind.startsWith('PAPO') && !group.hasPapo) throw new HistoricalConflict('Washa Papo kwenye mipangilio ya kikundi.');
  if (kind !== 'LOAN_IN' && kind !== 'LOAN_MISSED' && amount <= 0) throw new HistoricalConflict('Weka kiasi kikubwa kuliko sifuri.');
  let first = true;
  async function ledger(type: string, value: number, related?: string, due?: Date) {
    if (value <= 0) return;
    if (first && (kind === 'LOAN_IN' || manualInterest)) await tx.transaction.updateMany({
      where: { groupId, userId, interestLoanId: related, type: 'LOAN_MISSED', createdAt: { gte: date, lt: meetingDayEnd(date) } },
      data: { type: 'HISTORICAL_LOAN_EDIT' },
    });
    await tx.transaction.create({ data: { ...(first ? { id } : {}), groupId, userId, createdAt: date,
      type, amount: value, notes: reference, interestLoanId: related, interestDueAt: due } });
    first = false;
  }
  if (kind === 'LOAN_OUT') {
    const sameDisbursements = await tx.transaction.findMany({
      where: { groupId, userId, type: 'LOAN_DISBURSEMENT', amount, createdAt: { gte: date, lt: meetingDayEnd(date) } },
      select: { notes: true },
    });
    const normalizeReference = (value: string) => value.normalize('NFKC').toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (sameDisbursements.some(row => row.notes && normalizeReference(row.notes) === normalizeReference(reference))) {
      throw new HistoricalConflict('Mkopo wa mwanachama huyu wenye kiasi na rejea hii tayari umeandikwa kwa tarehe hii.');
    }
    const loan = await tx.loan.create({ data: { groupId, userId, createdAt: date, disbursedAt: date, principalAmount: amount,
      fundedAmount: amount, interestRate: 10, repaymentMonths: 2, totalRepayable: Math.round(amount * 110) / 100, repaymentPlan: { ...blankRepaymentPlan, meetingWeekday: group.historicalMeetingWeekday ?? group.meetingDayOfWeek },
      status: 'DISBURSED', guarantorStatus: 'ACCEPTED', dueDate: calendarLoanDue(date, 2, group.historicalMeetingWeekday ?? group.meetingDayOfWeek), nextInterestDue: calendarLoanDue(date, 1, group.historicalMeetingWeekday ?? group.meetingDayOfWeek) } });
    await ledger('LOAN_DISBURSEMENT', amount, loan.id);
  } else if (kind === 'PAPO_OUT') {
    const interestRate = group.papoMeetingInterest;
    await tx.papoTopUp.create({ data: { groupId, userId, createdAt: date, principalAmount: amount, fundedAmount: amount,
      interestRate, totalPayable: Math.round(amount * (100 + interestRate)) / 100,
      status: 'ACTIVE', dueDate: new Date(date.getTime() + group.topUpPapoWeeks * 7 * 86400000) } });
    await ledger('PAPO_TOPUP_DISBURSEMENT', amount);
  } else if (kind === 'LOAN_MISSED') {
    if (amount !== 0) throw new HistoricalConflict('Kwa kikao kisicho na malipo, weka sifuri.');
    const loan = await tx.loan.findFirst({ where: { id: debtId ?? '', groupId, userId, disbursedAt: { lt: meetingDayEnd(date) } } });
    if (!loan || !['DISBURSED', 'OVERDUE', 'REPAYMENT_PENDING', 'PAID'].includes(loan.status)) throw new HistoricalConflict('Chagua mkopo halali kwa tarehe hii.');
    const existing = await tx.transaction.findFirst({ where: { groupId, userId, interestLoanId: loan.id, createdAt: { gte: date, lt: meetingDayEnd(date) },
      type: { in: ['LOAN_MISSED', 'LOAN_REPAYMENT', 'LOAN_INTEREST_REPAYMENT'] } }, select: { id: true } });
    if (existing) throw new HistoricalConflict('Mkopo huu tayari una taarifa ya marejesho kwa tarehe hiyo.');
    await tx.transaction.create({ data: { id, groupId, userId, type: 'LOAN_MISSED', amount: 0, createdAt: date, notes: event.reference, interestLoanId: loan.id } });
  } else if (kind === 'LOAN_IN' || manualInterest) {
    const loan = await tx.loan.findFirst({ where: { id: debtId ?? '', groupId, userId, disbursedAt: { lt: meetingDayEnd(date) }, status: { in: ['DISBURSED','OVERDUE'] } } });
    if (!loan?.disbursedAt) throw new HistoricalConflict('Chagua mkopo uliotolewa kabla au siku ya kikao hiki.');
    if (!loan.repaymentPlan) {
      const later = await tx.transaction.count({ where: { groupId, userId, type: { in: ['LOAN_INTEREST_REPAYMENT','LOAN_REPAYMENT'] }, createdAt: { gte: meetingDayEnd(date) } } });
      if (later) throw new HistoricalConflict('Ingiza marejesho kwa mpangilio wa tarehe.');
      const installments = unpaidInterestInstallments(loan);
      if (manualInterest) {
        const due = installments.reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
        let remaining = Math.round(amount * 100);
        if (remaining > due) throw new HistoricalConflict('Kiasi kinazidi riba iliyobaki.');
        for (const installment of installments) {
          const paid = Math.min(remaining, Math.round(installment.amount * 100));
          await ledger('LOAN_INTEREST_REPAYMENT', paid / 100, loan.id, installment.dueAt ?? undefined);
          remaining -= paid;
        }
        const amountPaid = Math.round((loan.amountPaid + amount) * 100) / 100;
        await tx.loan.update({ where: { id: loan.id }, data: {
          amountPaid, status: amountPaid >= loan.totalRepayable ? 'PAID' : loan.status,
          nextInterestDue: unpaidInterestInstallments({ ...loan, amountPaid })[0]?.dueAt ?? null,
        } });
        return;
      }
      const principalLeft = Math.max(0, Math.round((loan.totalRepayable - loan.amountPaid - installments.reduce((sum, row) => sum + row.amount, 0)) * 100) / 100);
      if (amount > principalLeft) throw new HistoricalConflict('Kiasi kinazidi mtaji uliobaki.');
      const interest = installments.reduce((sum, row) => sum + row.amount, 0);
      if (!interest && !amount) throw new HistoricalConflict('Hakuna malipo ya kuhifadhi.');
      const amountPaid = Math.round((loan.amountPaid + amount + interest) * 100) / 100;
      await tx.loan.update({ where: { id: loan.id }, data: { amountPaid, status: amountPaid >= loan.totalRepayable ? 'PAID' : 'DISBURSED', nextInterestDue: null } });
      await ledger('LOAN_REPAYMENT', amount, loan.id);
      for (const installment of installments) await ledger('LOAN_INTEREST_REPAYMENT', installment.amount, loan.id, installment.dueAt ?? undefined);
      return;
    }
    const plan = loan.repaymentPlan as RepaymentPlan;
    if (plan.history?.some(p => new Date(p.receivedAt ?? p.requestedAt) > date)) throw new HistoricalConflict('Ingiza marejesho kwa mpangilio wa tarehe. Mkopo una malipo ya baadaye tayari.');
    const quote = repaymentQuote(loan.principalAmount, plan, loan.disbursedAt, date, group.meetingDayOfWeek);
    const firstInterest = Math.min(amount, quote.firstInterest);
    const secondInterest = Math.round((amount - firstInterest) * 100) / 100;
    const pay = manualInterest
      ? (secondInterest <= quote.secondInterest ? { principal: 0, first: firstInterest, second: secondInterest } : null)
      : quotePayment(quote, amount, event.includeSecond ?? false);
    if (!pay) throw new HistoricalConflict(manualInterest ? 'Kiasi kinazidi riba iliyobaki.' : 'Kiasi hakilingani na salio la mkopo.');
    const receivedAt = date.toISOString();
    const updated: RepaymentPlan = { ...plan, principalPaid: Math.round((plan.principalPaid + pay.principal) * 100) / 100,
      firstPaid: plan.firstPaid || (pay.first > 0 && pay.first >= quote.firstInterest),
      secondPaid: plan.secondPaid || (pay.second > 0 && pay.second >= quote.secondInterest),
      ...(manualInterest ? {
        firstInterestCredit: Math.round(((plan.firstInterestCredit ?? 0) + pay.first) * 100) / 100,
        secondInterestCredit: Math.round(((plan.secondInterestCredit ?? 0) + pay.second) * 100) / 100,
      } : {}),
      history: [...(plan.history ?? []), { ...pay, id, status: 'APPROVED', reason: reference, requestedAt: receivedAt, receivedAt }] };
    const next = repaymentQuote(loan.principalAmount, updated, loan.disbursedAt, date, group.meetingDayOfWeek);
    const amountPaid = Math.round((loan.amountPaid + pay.principal + pay.first + pay.second) * 100) / 100;
    await tx.loan.update({ where: { id: loan.id }, data: { repaymentPlan: updated, amountPaid, totalRepayable: amountPaid + next.dueBalance,
      status: next.principalRemaining === 0 ? 'PAID' : loanPastDue(next, date) ? 'OVERDUE' : 'DISBURSED',
      nextInterestDue: next.principalRemaining === 0 ? null : !updated.firstPaid ? next.firstDue : !updated.secondPaid ? next.secondDue : null } });
    await ledger('LOAN_REPAYMENT', pay.principal, loan.id);
    await ledger('LOAN_INTEREST_REPAYMENT', pay.first, loan.id, new Date(meetingDayEnd(quote.firstDue).getTime() - 1));
    await ledger('LOAN_INTEREST_REPAYMENT', pay.second, loan.id, new Date(meetingDayEnd(quote.secondDue).getTime() - 1));
  } else if (kind === 'PAPO_IN') {
    const entry = await tx.papoTopUp.findFirst({ where: { id: debtId ?? '', groupId, userId, createdAt: { lt: meetingDayEnd(date) }, status: { in: ['ACTIVE','OVERDUE'] } } });
    if (!entry) throw new HistoricalConflict('Chagua Papo iliyotolewa kabla au siku ya kikao hiki.');
    if (await tx.transaction.count({ where: { groupId, userId, type: { in: ['PAPO_TOPUP_REPAYMENT','PAPO_TOPUP_INTEREST_REPAYMENT'] }, createdAt: { gte: meetingDayEnd(date) } } })) {
      throw new HistoricalConflict('Ingiza marejesho ya Papo kwa mpangilio wa tarehe.');
    }
    const pay = papoPayment(entry, amount);
    if (!pay) throw new HistoricalConflict('Kiasi kinazidi salio la Papo.');
    await tx.papoTopUp.update({ where: { id: entry.id }, data: { amountPaid: pay.totalPaid, status: pay.remaining === 0 ? 'PAID' : 'ACTIVE' } });
    await ledger('PAPO_TOPUP_REPAYMENT', pay.principal);
    await ledger('PAPO_TOPUP_INTEREST_REPAYMENT', pay.interest);
  } else if (kind === 'EXPENSE') {
    if (!event.title) throw new HistoricalConflict('Weka maelezo ya matumizi.');
    await tx.groupExpense.create({ data: { groupId, category: 'OPERATIONS', title: event.title, amount, recordedBy: 'Mwenyekiti', createdAt: date } });
    await ledger('HISTORICAL_EXPENSE', amount);
  } else if (kind === 'FINE_PAID') {
    const fine = await tx.fineRecord.findFirst({ where: { id: debtId ?? '', groupId, userId, createdAt: { lt: meetingDayEnd(date) }, isPaid: false } });
    if (!fine || fine.amount !== amount) throw new HistoricalConflict('Chagua faini na tumia kiasi chake kamili.');
    await tx.fineRecord.update({ where: { id: fine.id }, data: { isPaid: true, paidAt: date } });
    await ledger('HISTORICAL_FINE', amount, fine.id);
  } else {
    await ledger('PAPO_INTEREST', amount);
  }
}

export async function correctHistoricalLoan(tx: Prisma.TransactionClient, groupId: string, editor: string, id: string, before: Date, after: Date, amount: number | undefined, includeSecond?: boolean) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new HistoricalConflict('Tukio hili halikurekodiwa kupitia daftari la nyuma.');
  const ledger = await tx.transaction.findFirst({ where: { id, groupId, createdAt: { gte: before, lt: meetingDayEnd(before) },
    type: { in: ['LOAN_DISBURSEMENT', 'LOAN_REPAYMENT', 'LOAN_INTEREST_REPAYMENT'] } } });
  if (!ledger?.interestLoanId || !ledger.notes) throw new HistoricalConflict('Tukio la mkopo halijapatikana.');
  const loan = await tx.loan.findFirst({ where: { id: ledger.interestLoanId, groupId, userId: ledger.userId } });
  if (!loan?.disbursedAt || !loan.repaymentPlan) throw new HistoricalConflict('Rekodi hii ya zamani haiwezi kusahihishwa kupitia fomu hii.');
  const plan = loan.repaymentPlan as RepaymentPlan;
  const group = await tx.group.findUniqueOrThrow({ where: { id: groupId }, select: { meetingDayOfWeek: true } });
  if (loan.status === 'REPAYMENT_PENDING') throw new HistoricalConflict('Malizia ombi linalosubiri kabla ya kusahihisha rekodi.');
  if (ledger.type === 'LOAN_DISBURSEMENT') {
    if (amount === undefined || amount <= 0) throw new HistoricalConflict('Kiasi cha mkopo lazima kiwe zaidi ya sifuri.');
    if (loan.amountPaid > 0 || plan.history?.length || plan.latest) throw new HistoricalConflict('Mkopo wenye marejesho unahitaji uhakiki wa daftari kabla ya kubadili kiasi au tarehe ya kutolewa.');
    await tx.loan.update({ where: { id: loan.id }, data: {
      createdAt: after, disbursedAt: after, dueDate: calendarLoanDue(after, 2, plan.meetingWeekday ?? group.meetingDayOfWeek), nextInterestDue: calendarLoanDue(after, 1, plan.meetingWeekday ?? group.meetingDayOfWeek),
      principalAmount: amount, fundedAmount: amount, totalRepayable: Math.round(amount * 110) / 100,
    } });
    const newId = createHash('sha256').update(JSON.stringify([groupId, after.toISOString(), ledger.notes.toLowerCase()])).digest('hex');
    if (newId !== id && await tx.transaction.findUnique({ where: { id: newId } })) throw new HistoricalConflict('Rejea tayari inatumika kwenye tarehe hiyo.');
    await tx.transaction.update({ where: { id }, data: { id: newId, amount, createdAt: after } });
  } else if (amount === undefined) {
    if (loan.disbursedAt >= meetingDayEnd(after)) throw new HistoricalConflict('Tarehe ya malipo isiwe kabla ya mkopo kutolewa.');
    const history = plan.history ?? [];
    const index = history.findIndex(payment => payment.id === id && payment.status === 'APPROVED');
    if (index < 0) throw new HistoricalConflict('Malipo hayapatikani kwenye mpango wa mkopo.');
    const dateOf = (payment: typeof history[number]) => localDate(new Date(payment.receivedAt ?? payment.requestedAt));
    const target = localDate(after);
    const previous = history.slice(0, index).reverse().find(payment => payment.status === 'APPROVED');
    const next = history.slice(index + 1).find(payment => payment.status === 'APPROVED');
    if ((previous && dateOf(previous) > target) || (next && dateOf(next) < target)) {
      throw new HistoricalConflict('Tarehe hiyo inabadilisha mpangilio wa marejesho. Sahihisha tarehe kwa mpangilio wa malipo.');
    }
    if (before.getTime() !== after.getTime()) {
      const newId = createHash('sha256').update(JSON.stringify([groupId, after.toISOString(), ledger.notes.toLowerCase()])).digest('hex');
      if (await tx.transaction.findUnique({ where: { id: newId } })) throw new HistoricalConflict('Rejea tayari inatumika kwenye tarehe hiyo.');
      await tx.transaction.updateMany({
        where: { groupId, userId: loan.userId, id: { not: id }, interestLoanId: loan.id, createdAt: ledger.createdAt, notes: ledger.notes,
          type: { in: ['LOAN_REPAYMENT', 'LOAN_INTEREST_REPAYMENT'] } },
        data: { createdAt: after },
      });
      await tx.transaction.updateMany({
        where: { groupId, userId: loan.userId, interestLoanId: loan.id, type: 'LOAN_MISSED', createdAt: { gte: after, lt: meetingDayEnd(after) } },
        data: { type: 'HISTORICAL_LOAN_EDIT' },
      });
      await tx.transaction.update({ where: { id }, data: { id: newId, createdAt: after } });
      const updated = { ...history[index], id: newId, receivedAt: after.toISOString() };
      await tx.loan.update({ where: { id: loan.id }, data: {
        repaymentPlan: { ...plan, latest: plan.latest?.id === id ? updated : plan.latest,
          history: history.map((payment, i) => i === index ? updated : payment) },
      } });
    }
  } else {
    if (ledger.notes.startsWith(historicalInterestPrefix)) throw new HistoricalConflict('Kwa riba iliyoingizwa kwa kiasi halisi, hariri tarehe pekee.');
    const history = plan.history ?? [];
    const latest = history.at(-1);
    if (latest?.id !== id || latest.status !== 'APPROVED') throw new HistoricalConflict('Marekebisho yanaruhusiwa kwa marejesho ya mwisho ili kulinda hesabu za malipo yanayofuata.');
    const restored: RepaymentPlan = {
      ...plan, history: history.slice(0, -1), principalPaid: Math.round((plan.principalPaid - latest.principal) * 100) / 100,
      firstPaid: plan.firstPaid && !latest.first, secondPaid: plan.secondPaid && !latest.second,
    };
    const previousAmount = Math.round((loan.amountPaid - latest.principal - latest.first - latest.second) * 100) / 100;
    const quote = repaymentQuote(loan.principalAmount, restored, loan.disbursedAt, after, group.meetingDayOfWeek);
    await tx.loan.update({ where: { id: loan.id }, data: {
      status: 'DISBURSED', repaymentPlan: restored, amountPaid: previousAmount,
      totalRepayable: previousAmount + quote.dueBalance,
    } });
    await tx.transaction.deleteMany({ where: {
      groupId, userId: loan.userId, interestLoanId: loan.id, createdAt: ledger.createdAt, notes: ledger.notes,
      type: { in: ['LOAN_REPAYMENT', 'LOAN_INTEREST_REPAYMENT'] },
    } });
    const originalReference = ledger.notes;
    await saveHistoricalEvent(tx, groupId, after, { kind: 'LOAN_IN', userId: loan.userId, debtId: loan.id, amount, reference: originalReference, includeSecond: includeSecond ?? latest.second > 0 });
  }
  await tx.transaction.create({ data: { groupId, userId: loan.userId, type: 'HISTORICAL_LOAN_EDIT', amount: 0,
    notes: JSON.stringify({ editor, eventId: id, loanId: loan.id, before: { date: before.toISOString(), amount: ledger.amount },
      after: { date: after.toISOString(), principal: amount } }) } });
}
