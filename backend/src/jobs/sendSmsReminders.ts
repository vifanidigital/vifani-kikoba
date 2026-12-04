import 'dotenv/config';
import { createHash } from 'node:crypto';
import { prisma } from '../lib/prisma';
import { calendarLoanDue, currentLoanQuote, type RepaymentPlan } from '../lib/loanRepayment';
import { unpaidInterestInstallments } from '../lib/loanInterest';
import { localDate } from '../lib/meetingCalendar';
import { loanReminderDate, meetingReminder, pastFineMonth, reminderDay } from '../lib/smsReminderCalendar';

type Reminder = { key: string; phone: string; message: string };

function normalizePhone(value: string) {
  const clean = value.replace(/[^0-9+]/g, '').replace(/^\+/, '').replace(/^00/, '').replace(/^0/, '255');
  return /^[1-9][0-9]{8,14}$/.test(clean) ? '+' + clean : null;
}

async function* dueReminders(now: Date): AsyncGenerator<Reminder> {
  const today = reminderDay(now);
  const date = localDate(today);
  const groups = await prisma.group.findMany({ where: { cycleClosedAt: null }, select: { id: true, name: true, meetingDayOfWeek: true } });
  for (const group of groups) {
    const groupId = group.id;
    const label = group.name.replace(/\s+/g, ' ').trim().slice(0, 60);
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
        message: 'Vifani Jamii: Leo ni tarehe ya ' + (last ? 'marejesho ya mkopo mkubwa na riba inayodaiwa' : 'kulipa riba ya mkopo mkubwa') +
          ' kwa ' + label + '. Angalia app kwa taarifa.',
      };
    }
    for (const row of topUps) {
      if (row.dueDate && localDate(row.dueDate) === date && row.totalPayable > row.amountPaid) yield {
        key: ['papo', groupId, row.id, date].join(':'), phone: phones.get(row.userId)!,
        message: 'Vifani Jamii: Leo ni tarehe ya kurejesha Papo ya hiari kwa ' + label + '. Angalia app kwa taarifa.',
      };
    }
    for (const row of fines) {
      if (pastFineMonth(row.createdAt, today)) yield {
        key: ['fine-month', groupId, row.id].join(':'), phone: phones.get(row.userId)!,
        message: 'Vifani Jamii: Una faini ya ' + label + ' iliyokaa zaidi ya mwezi. Angalia app kwa taarifa.',
      };
    }
  }
}

async function dispatch(reminder: Reminder, endpoint: URL, token: string) {
  const id = createHash('sha256').update(reminder.key).digest('hex');
  const now = new Date();
  const leasedUntil = new Date(now.getTime() + 5 * 60 * 1000);
  await prisma.smsReminder.createMany({ data: [{ id, leasedUntil: new Date(0) }], skipDuplicates: true });
  const claimed = await prisma.smsReminder.updateMany({
    where: { id, sentAt: null, leasedUntil: { lte: now } }, data: { leasedUntil },
  });
  if (!claimed.count) return false;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Idempotency-Key': id },
    body: JSON.stringify({ to: reminder.phone, message: reminder.message }),
    signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  if (!response.ok) throw Error('SMS gateway rejected request with status ' + response.status);
  await prisma.smsReminder.update({ where: { id }, data: { sentAt: new Date() } });
  return true;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const token = process.env.SMS_REMINDER_TOKEN?.trim();
  const address = process.env.SMS_REMINDER_ENDPOINT?.trim();
  if (!dryRun && (!address || !token)) {
    console.log('SMS reminders disabled. Configure SMS_REMINDER_ENDPOINT and SMS_REMINDER_TOKEN.');
    return;
  }
  const endpoint = address && !dryRun ? new URL(address) : null;
  if (endpoint && (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password)) throw Error('Use an HTTPS SMS endpoint without embedded credentials.');
  let candidates = 0, sent = 0, failures = 0;
  for await (const reminder of dueReminders(new Date())) {
    candidates++;
    if (endpoint && token) {
      try { if (await dispatch(reminder, endpoint, token)) sent++; }
      catch { failures++; }
    }
  }
  console.log(JSON.stringify({ dryRun, candidates, sent, failures }));
  if (failures) process.exitCode = 1;
}

main().catch(() => { console.error('SMS reminder job failed.'); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
