import assert from 'node:assert/strict';
import test from 'node:test';
import type { Prisma } from '@prisma/client';
import { HistoricalConflict, saveHistoricalEvent } from '../src/lib/historicalEvents';
import { parseMeetingDate } from '../src/lib/meetingCalendar';

test('historical loan disbursements reject a repeated reference with different case and punctuation', async () => {
  let created = 0;
  const tx = {
    transaction: { findUnique: async () => null, findMany: async () => [{ notes: 'Mkopo mkubwa' }], create: async () => ({}) },
    group: { findUniqueOrThrow: async () => ({ meetingDayOfWeek: 4 }) },
    groupMember: { findUnique: async () => ({ removedAt: null }) },
    loan: { create: async () => { created++; return { id: 'loan' }; } },
  } as unknown as Prisma.TransactionClient;
  const date = parseMeetingDate('2026-07-16')!;
  const action = { kind: 'LOAN_OUT', userId: 'member', amount: 105000 } as const;
  await assert.rejects(saveHistoricalEvent(tx, 'group', date, { ...action, reference: '  Mkopo Mkubwa.  ' }), HistoricalConflict);
  assert.equal(created, 0);
  await saveHistoricalEvent(tx, 'group', date, { ...action, reference: 'Mkopo awamu 2' });
  assert.equal(created, 1);
});
