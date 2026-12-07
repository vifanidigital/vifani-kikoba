import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { localDate } from './meetingCalendar';

export const automaticLoanFine = 'LATE_LOAN_INT_AUTO';

export async function ensureLateLoanFine(
  tx: Prisma.TransactionClient,
  loan: { id: string; groupId: string; userId: string },
  due: Date,
  recordedAt: Date,
  amount: number,
) {
  if (!Number.isFinite(amount) || amount <= 0 || localDate(recordedAt) <= localDate(due)) return false;
  const key = createHash('sha256').update('loan-late:' + loan.id + ':' + localDate(due)).digest('hex');
  const id = [key.slice(0, 8), key.slice(8, 12), '4' + key.slice(13, 16), 'a' + key.slice(17, 20), key.slice(20, 32)].join('-');
  const data = {
    id, groupId: loan.groupId, userId: loan.userId, category: automaticLoanFine,
    reason: 'Kuchelewesha marejesho ya mkopo wa tarehe ' + localDate(due),
    amount, createdAt: recordedAt, smsNoticeAt: new Date(),
  };
  await tx.fineRecord.upsert({ where: { id }, create: data, update: {} });
  return true;
}
