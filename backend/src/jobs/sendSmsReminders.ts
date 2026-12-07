import 'dotenv/config';
import { createHash } from 'node:crypto';
import { formatReminderSms, submitNextSms, type NextSmsConfig } from '../lib/nextSms';
import { prisma } from '../lib/prisma';
import { calendarLoanDue, currentLoanQuote, type RepaymentPlan } from '../lib/loanRepayment';
import { unpaidInterestInstallments } from '../lib/loanInterest';
import { localDate } from '../lib/meetingCalendar';
import { loanReminderDate, meetingReminder, pastFineMonth, reminderDay, repaymentReminder } from '../lib/smsReminderCalendar';

type Reminder = { key: string; phone: string; message: string };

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
    where: { smsNoticeAt: { gt: new Date(now.getTime() - 86400000) }, amount: { gt: 0 }, group: { cycleClosedAt: null } },
    select: { id: true, userId: true, amount: true, reason: true, createdAt: true, isPaid: true,
      user: { select: { phone: true } },
      group: { select: { name: true, members: { where: { isActive: true, removedAt: null }, select: { userId: true } } } },
    },
  });
  for (const fine of fines) {
    const phone = normalizePhone(fine.user.phone);
    if (!phone || !fine.group.members.some(member => member.userId === fine.userId)) continue;
    const status = fine.isPaid ? 'Imelipwa.' : 'Angalia Vifani Jamii.';
    yield {
      key: 'fine-new:' + fine.id, phone,
      message: formatReminderSms(fine.group.name, 'Faini TZS ' + fine.amount + ' ya ' +
        displayDate(localDate(fine.createdAt)) + '. ' + status, fine.reason),
    };
  }
}

async function* dueReminders(now: Date): AsyncGenerator<Reminder> {
  const today = reminderDay(now);
  const groups = await prisma.group.findMany({ where: { cycleClosedAt: null }, select: { id: true, name: true, meetingDayOfWeek: true } });
  for (const group of groups) {
    const groupId = group.id;
    const message = (text: string) => formatReminderSms(group.name, text + ' Angalia Vifani Jamii.');
    const members = await prisma.groupMember.findMany({
      where: { groupId, isActive: true, removedAt: null }, select: { userId: true, user: { select: { phone: true } } },
    });
    const phones = new Map<string, string>();
    for (const member of members) {
      const phone = normalizePhone(member.user.phone);
      if (phone) phones.set(member.userId, phone);
    }
    if (!phones.size) continue;
    const where = { groupId, userId: { in: [...phones.keys()] } };
    const [loans, topUps, fines] = await Promise.all([
      prisma.loan.findMany({ where: { ...where, status: { in: ['DISBURSED', 'OVERDUE'] } } }),
      prisma.papoTopUp.findMany({ where: { ...where, status: { in: ['ACTIVE', 'OVERDUE'] } } }),
      prisma.fineRecord.findMany({ where: { ...where, isPaid: false, amount: { gt: 0 } }, select: { id: true, userId: true, createdAt: true } }),
    ]);

    const meeting = meetingReminder(today, group.meetingDayOfWeek);
    if (meeting) for (const [userId, phone] of phones) yield {
      key: ['meeting', groupId, userId, meeting.meeting, meeting.advance ? 'D3' : 'D0'].join(':'),
      phone, message: 'Vifani Jamii: Kumbusho la michango ya ' + label + ' kwa kikao cha ' + meeting.meeting + '. Angalia app kwa taarifa.',
    };
    for (const loan of loans) {
      const weekday = (loan.repaymentPlan as RepaymentPlan | null)?.meetingWeekday ?? group.meetingDayOfWeek;
      const quote = currentLoanQuote(loan, now, weekday);
      const interestDue = quote ? (quote.firstInterest > 0 && localDate(quote.firstDue) === date) ||
        (quote.secondInterest > 0 && localDate(quote.secondDue) === date) :
        unpaidInterestInstallments(loan).some(row => loanReminderDate(row.dueAt, weekday) === date);
      const maturity = loan.dueDate ?? (loan.disbursedAt && calendarLoanDue(loan.disbursedAt, loan.repaymentMonths, weekday));
      const last = (quote?.dueBalance ?? loan.totalRepayable - loan.amountPaid) > 0 && loanReminderDate(maturity, weekday) === date;
      if (interestDue || last) yield {
        key: ['loan', groupId, loan.id, date].join(':'), phone: phones.get(loan.userId)!,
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
          key: ['loan', groupId, loan.id, due, ...(stage === 'D5' ? [stage] : [])].join(':'), phone: phones.get(loan.userId)!,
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
        key: ['papo', groupId, row.id, due, ...(stage === 'D5' ? [stage] : [])].join(':'), phone: phones.get(row.userId)!,
        message: message('Tunakukumbusha kurejesha Papo ya hiari ifikapo ' + displayDate(due) + '.'),
      };
    }
    for (const row of fines) {
      if (pastFineMonth(row.createdAt, today)) yield {
        key: ['fine-month', groupId, row.id].join(':'), phone: phones.get(row.userId)!,
        message: message('Tunakukumbusha kulipa faini ambayo haijalipwa kwa mwezi mmoja.'),
      };
    }
    }
  }
}

async function dispatch(reminder: Reminder, config: NextSmsConfig) {
  const id = createHash('sha256').update(reminder.key).digest('hex');
  const now = new Date();
  // NextSMS uses reference for reporting. Hold uncertain submissions for reconciliation.
  const leasedUntil = new Date('9999-01-01T00:00:00Z');
  await prisma.smsReminder.createMany({ data: [{ id, leasedUntil: new Date(0) }], skipDuplicates: true });
  const claimed = await prisma.smsReminder.updateMany({
    where: { id, sentAt: null, leasedUntil: { lte: now } }, data: { leasedUntil },
  });
  if (!claimed.count) return false;
  const reference = id.slice(0, 50);
  try {
    const status = await submitNextSms(config, reminder.phone, reminder.message, reference);
    if (status === 'accepted') {
      await prisma.smsReminder.update({ where: { id }, data: { sentAt: new Date() } });
      return true;
    }
    await prisma.smsReminder.update({ where: { id }, data: { leasedUntil: new Date(0) } });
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

main().catch((error: unknown) => {
  console.error(error instanceof Error && error.message.startsWith('Configure ') ? error.message : 'SMS reminder job failed.'); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
