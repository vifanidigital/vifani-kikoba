import 'dotenv/config';
import { createHash } from 'node:crypto';
import { formatFineSummary, formatReminderSms, submitNextSms, type NextSmsConfig } from '../lib/nextSms';
import { prisma } from '../lib/prisma';
import { calendarLoanDue, currentLoanQuote, type RepaymentPlan } from '../lib/loanRepayment';
import { unpaidInterestInstallments } from '../lib/loanInterest';
import { subscriptionAccess } from '../lib/subscription';
import { localDate } from '../lib/meetingCalendar';
import { loanReminderDate, meetingReminder, pastFineMonth, reminderDay, repaymentReminder } from '../lib/smsReminderCalendar';

type FineItem = { key: string; category: string; reason: string; amount: number };
type FineReminder = { groupId: string; phone: string; member: string; group: string; date?: string; fines: FineItem[] };
type Reminder = { groupId: string; key: string; phone: string; message: string } | FineReminder;

const reminderId = (key: string) => createHash('sha256').update(key).digest('hex');

function normalizePhone(value: string) {
  const clean = value.replace(/[^0-9+]/g, '').replace(/^\+/, '').replace(/^00/, '').replace(/^0/, '255');
  return /^[1-9][0-9]{8,14}$/.test(clean) ? '+' + clean : null;
}

function displayDate(date: string) {
  const [year, month, day] = date.split('-');
  return day + '/' + month + '/' + year;
}

async function* newFineReminders(now: Date): AsyncGenerator<Reminder> {
  const fines = await prisma.fineRecord.findMany({
    where: { smsNoticeAt: { gt: new Date(now.getTime() - 86400000) }, amount: { gt: 0 }, group: { cycleClosedAt: null, smsRemindersEnabled: true, subscriptionStatus: { not: 'SUSPENDED' }, paidUntil: { gt: now } } },
    orderBy: { id: 'asc' },
    select: { id: true, groupId: true, userId: true, category: true, amount: true, reason: true, createdAt: true,
      user: { select: { phone: true, fullName: true } },
      group: { select: { name: true, members: { where: { isActive: true, removedAt: null }, select: { userId: true } } } },
    },
  });
  const batches = new Map<string, FineReminder>();
  for (const fine of fines) {
    const phone = normalizePhone(fine.user.phone);
    if (!phone || !fine.group.members.some(member => member.userId === fine.userId)) continue;
    const day = localDate(fine.createdAt);
    const key = [fine.groupId, fine.userId, day].join(':');
    const batch = batches.get(key) ?? {
      groupId: fine.groupId, phone, member: fine.user.fullName, group: fine.group.name, date: displayDate(day), fines: [],
    };
    batch.fines.push({ key: 'fine-new:' + fine.id, category: fine.category, reason: fine.reason, amount: fine.amount });
    batches.set(key, batch);
  }
  yield* batches.values();
}

async function* dueReminders(now: Date): AsyncGenerator<Reminder> {
  const today = reminderDay(now);
  const groups = await prisma.group.findMany({ where: { cycleClosedAt: null, smsRemindersEnabled: true, subscriptionStatus: { not: 'SUSPENDED' }, paidUntil: { gt: now } }, select: { id: true, name: true, meetingDayOfWeek: true } });
  for (const group of groups) {
    const groupId = group.id;
    const message = (text: string) => formatReminderSms(group.name, text + ' Angalia Vifani Jamii.');
    const members = await prisma.groupMember.findMany({
      where: { groupId, isActive: true, removedAt: null }, select: { userId: true, user: { select: { phone: true, fullName: true } } },
    });
    const phones = new Map<string, string>();
    const names = new Map(members.map(member => [member.userId, member.user.fullName]));
    for (const member of members) {
      const phone = normalizePhone(member.user.phone);
      if (phone) phones.set(member.userId, phone);
    }
    if (!phones.size) continue;
    const where = { groupId, userId: { in: [...phones.keys()] } };
    const [loans, topUps, fines] = await Promise.all([
      prisma.loan.findMany({ where: { ...where, status: { in: ['DISBURSED', 'OVERDUE'] } } }),
      prisma.papoTopUp.findMany({ where: { ...where, status: { in: ['ACTIVE', 'OVERDUE'] } } }),
      prisma.fineRecord.findMany({ where: { ...where, isPaid: false, amount: { gt: 0 } }, orderBy: { id: 'asc' }, select: { id: true, userId: true, createdAt: true, category: true, reason: true, amount: true } }),
    ]);

    const meeting = meetingReminder(today, group.meetingDayOfWeek);
    if (meeting) for (const [userId, phone] of phones) yield {
      groupId, key: ['meeting', groupId, userId, meeting.meeting, meeting.advance ? 'D3' : 'D0'].join(':'),
      phone,
      message: message('Tunakukumbusha michango ya kikao cha ' + displayDate(meeting.meeting) + '.'),
    };
    for (const loan of loans) {
      const weekday = (loan.repaymentPlan as RepaymentPlan | null)?.meetingWeekday ?? group.meetingDayOfWeek;
      const quote = currentLoanQuote(loan, now, weekday);
      const interestDates = new Set(quote
        ? [quote.firstInterest > 0 ? localDate(quote.firstDue) : null, quote.secondInterest > 0 ? localDate(quote.secondDue) : null]
        : unpaidInterestInstallments(loan).map(row => loanReminderDate(row.dueAt, weekday)));
      const maturity = loan.dueDate ?? (loan.disbursedAt && calendarLoanDue(loan.disbursedAt, loan.repaymentMonths, weekday));
      const maturityDate = (quote?.dueBalance ?? loan.totalRepayable - loan.amountPaid) > 0
        ? loanReminderDate(maturity, weekday) : null;
      for (const due of new Set([...interestDates, maturityDate])) {
        if (!due) continue;
        const stage = repaymentReminder(today, due);
        if (!stage) continue;
        const item = due === maturityDate
          ? (interestDates.has(due) ? 'mkopo mkubwa na riba yake' : 'mkopo mkubwa')
          : 'riba ya mkopo mkubwa';
        yield {
          groupId, key: ['loan', groupId, loan.id, due, ...(stage === 'D5' ? [stage] : [])].join(':'), phone: phones.get(loan.userId)!,
          message: message('Tunakukumbusha kulipa ' + item + ' ifikapo ' + displayDate(due) + '.'),
        };
      }
    }
    for (const row of topUps) {
      if (!row.dueDate || row.totalPayable <= row.amountPaid) continue;
      const due = localDate(row.dueDate);
      const stage = repaymentReminder(today, due);
      if (!stage) continue;
      yield {
        groupId, key: ['papo', groupId, row.id, due, ...(stage === 'D5' ? [stage] : [])].join(':'), phone: phones.get(row.userId)!,
        message: message('Tunakukumbusha kurejesha Papo ya hiari ifikapo ' + displayDate(due) + '.'),
      };
    }
    const overdue = new Map<string, FineReminder>();
    for (const row of fines) {
      if (!pastFineMonth(row.createdAt, today)) continue;
      const batch = overdue.get(row.userId) ?? {
        groupId, phone: phones.get(row.userId)!, member: names.get(row.userId) ?? '', group: group.name, fines: [],
      };
      batch.fines.push({ key: ['fine-month', groupId, row.id].join(':'), category: row.category, reason: row.reason, amount: row.amount });
      overdue.set(row.userId, batch);
    }
    yield* overdue.values();
  }
}

async function dispatch(reminder: Reminder, config: NextSmsConfig) {
  const group = await prisma.group.findUnique({ where: { id: reminder.groupId },
    select: { cycleClosedAt: true, subscriptionStatus: true, trialEndsAt: true, paidUntil: true, smsRemindersEnabled: true } });
  if (!group || group.cycleClosedAt || !group.smsRemindersEnabled || subscriptionAccess(group) !== 'ACTIVE') return false;
  const finesById = 'fines' in reminder
    ? new Map(reminder.fines.map(fine => [reminderId(fine.key), fine]))
    : null;
  const requestedIds = 'key' in reminder ? [reminderId(reminder.key)] : [...finesById!.keys()];
  const now = new Date();
  // Keep one ledger entry per fine, including entries sent by earlier versions.
  const leasedUntil = new Date('9999-01-01T00:00:00Z');
  await prisma.smsReminder.createMany({
    data: requestedIds.map(id => ({ id, leasedUntil: new Date(0) })), skipDuplicates: true,
  });
  const claimed = await prisma.smsReminder.updateManyAndReturn({
    where: { id: { in: requestedIds }, sentAt: null, leasedUntil: { lte: now } },
    data: { leasedUntil }, select: { id: true },
  });
  if (!claimed.length) return false;
  const ids = claimed.map(row => row.id).sort();
  const reference = (ids.length === 1 ? ids[0] : reminderId(ids.join(':'))).slice(0, 50);
  const message = 'message' in reminder ? reminder.message : formatFineSummary(
    reminder.member, reminder.group, ids.map(id => finesById!.get(id)!), reminder.date,
  );
  try {
    const status = await submitNextSms(config, reminder.phone, message, reference);
    if (status === 'accepted') {
      await prisma.smsReminder.updateMany({ where: { id: { in: ids } }, data: { sentAt: new Date() } });
      return true;
    }
    await prisma.smsReminder.updateMany({ where: { id: { in: ids } }, data: { leasedUntil: new Date(0) } });
  } catch {
    console.error('Check NextSMS reports before retrying. Reference:', reference);
    throw Error('SMS submission requires reconciliation.');
  }
  throw Error('NextSMS rejected the SMS.');
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const test = process.argv.includes('--nextsms-test');
  const token = process.env.NEXTSMS_API_TOKEN?.trim();
  const sender = process.env.NEXTSMS_SENDER_ID?.trim();
  const config = token && sender ? { token, sender } : null;
  if (test) {
    const phone = normalizePhone(process.env.NEXTSMS_TEST_PHONE ?? '');
    if (!config || !phone) throw Error('Configure NextSMS and a test phone.');
    const result = await submitNextSms(config, phone, 'Vifani Jamii: Jaribio la kumbusho la kikao.', 'vifani-test', true);
    console.log(JSON.stringify({ test: true, result }));
    if (result !== 'accepted') process.exitCode = 1;
    return;
  }
  if (!dryRun && !config) throw Error('Configure NEXTSMS_API_TOKEN and NEXTSMS_SENDER_ID.');

  let candidates = 0, sent = 0, failures = 0;
  const now = new Date();
  async function* candidatesForRun() {
    yield* newFineReminders(now);
    // 05:00 UTC is 08:00 in Tanzania. Retries reuse the same delivery keys.
    if (dryRun || now.getUTCHours() === 5) yield* dueReminders(now);
  }
  for await (const reminder of candidatesForRun()) {
    candidates++;
    if (!dryRun && config) {
      try { if (await dispatch(reminder, config)) sent++; }
      catch { failures++; }
    }
  }
  console.log(JSON.stringify({ dryRun, candidates, sent, failures }));
  if (failures) process.exitCode = 1;
}

const databaseHints: Record<string, string> = {
  P1000: 'Database authentication failed. Check DATABASE_URL in the Cron Job.',
  P1001: 'Database unreachable. Check DATABASE_URL and database access.',
  P1012: 'Check that DATABASE_URL is set in the Cron Job.',
  P1013: 'DATABASE_URL is invalid. Copy it from the backend Environment.',
  P2021: 'Database table missing. Deploy the backend and verify the Cron Job uses the same database.',
  P2022: 'Database column missing. Deploy the backend and verify the Cron Job uses the same database.',
};

main().catch((error: unknown) => {
  const details = error as { code?: unknown; errorCode?: unknown } | null;
  const code = details?.code ?? details?.errorCode;
  if (typeof code === 'string' && /^P[0-9]{4}$/.test(code)) {
    console.error('SMS reminder job failed:', code, databaseHints[code] ?? 'Database operation failed.');
  } else if (error instanceof Error && error.message.startsWith('Configure ')) {
    console.error(error.message);
  } else {
    console.error('SMS reminder job failed. Check Cron Job configuration.');
  }
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
