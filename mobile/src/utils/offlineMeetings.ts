import { isAxiosError } from 'axios';
import { randomUUID } from 'expo-crypto';
import { apiClient } from '../api/client';
import { getProtectedItem, removeProtectedItem, setProtectedItem } from './protectedStorage';

export type MeetingInput = {
  targetUserId: string;
  sharesCount: number;
  socialFundPaid: number;
  papoInterestPaid: number;
  selectedFineKeys: string[];
  markFinesPaid: boolean;
  sync: { id: string; day: string; cycleKey: string; expectedRecordId: string | null; rulesKey?: string; expectedPapoDue?: number };
};
type PendingMeeting = { input: MeetingInput; error?: string };
const MAX_PENDING = 35;
const activeSyncs = new Map<string, Promise<void>>();
const listeners = new Set<(scope: string, synced: boolean) => void>();
export function subscribeMeetings(listener: (scope: string, synced: boolean) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
let storage = Promise.resolve();

function serialized<T>(work: () => Promise<T>) {
  const result = storage.then(work);
  storage = result.then(() => {}, () => {});
  return result;
}
const key = (scope: string, suffix: string) => 'vifani_meeting_' + scope + '_' + suffix;
async function ids(scope: string): Promise<string[]> {
  return JSON.parse(await getProtectedItem(key(scope, 'queue')) ?? '[]');
}

export function pendingMeetings(scope: string): Promise<PendingMeeting[]> {
  return serialized(async () => {
    const items = await Promise.all((await ids(scope)).map(id => getProtectedItem(key(scope, id))));
    return items.flatMap(item => item ? [JSON.parse(item) as PendingMeeting] : []);
  });
}

export function queueMeeting(scope: string, input: Omit<MeetingInput, 'sync'>, sync: Omit<MeetingInput['sync'], 'id'>) {
  return serialized(async () => {
    const pending = await ids(scope);
    if (pending.length >= MAX_PENDING) throw new Error('Foleni imejaa. Unganisha intaneti ili kutuma rekodi.');
    for (const id of pending) {
      const raw = await getProtectedItem(key(scope, id));
      const row: PendingMeeting | undefined = raw ? JSON.parse(raw) : undefined;
      if (row?.input.targetUserId === input.targetUserId && row.input.sync.day === sync.day) {
        throw new Error('Mwanachama huyu tayari ana rekodi inayosubiri kwa tarehe hii.');
      }
    }
    const id = randomUUID();
    await setProtectedItem(key(scope, id), JSON.stringify({ input: { ...input, sync: { ...sync, id } } }));
    await setProtectedItem(key(scope, 'queue'), JSON.stringify([...pending, id]));
    listeners.forEach(listener => listener(scope, false));
  });
}

export function discardMeeting(scope: string, id: string, synced = false) {
  return serialized(async () => {
    await setProtectedItem(key(scope, 'queue'), JSON.stringify((await ids(scope)).filter(item => item !== id)));
    await removeProtectedItem(key(scope, id));
    listeners.forEach(listener => listener(scope, synced));
  });
}

export function syncMeetings(scope: string, token: string, signal: AbortSignal) {
  const existing = activeSyncs.get(scope);
  if (existing) return existing;
  const work = (async () => {
    for (const row of await pendingMeetings(scope)) {
      if (signal.aborted) return;
      if (row.error) continue;
      const { id } = row.input.sync;
      try {
        await apiClient.post('/shares/record-meeting', row.input, {
          signal, timeout: 8000, headers: { Authorization: 'Bearer ' + token },
        });
        await discardMeeting(scope, id, true);
      } catch (cause) {
        if (!isAxiosError(cause) || signal.aborted || !cause.response || cause.response.status >= 500 ||
          [401, 408, 429].includes(cause.response.status)) return;
        if (cause.response.data?.code === 'SUBSCRIPTION_READ_ONLY') return;
        const detail = cause.response.data?.error;
        await serialized(async () => {
          if ((await ids(scope)).includes(id)) {
            await setProtectedItem(key(scope, id), JSON.stringify({ ...row, error: typeof detail === 'string' ? detail.slice(0, 250) : 'Seva imekataa rekodi hii.' }));
          }
        });
        listeners.forEach(listener => listener(scope, false));
      }
    }
  })().finally(() => { activeSyncs.delete(scope); });
  activeSyncs.set(scope, work);
  return work;
}

type Snapshot = { generation: 'a' | 'b'; count: number };
async function snapshot(scope: string): Promise<Snapshot | null> {
  const raw = await getProtectedItem(key(scope, 'snapshot'));
  if (!raw) return null;
  const value: Snapshot = JSON.parse(raw);
  return (value.generation === 'a' || value.generation === 'b') &&
    Number.isInteger(value.count) && value.count > 0 && value.count <= 100 ? value : null;
}
const part = (scope: string, generation: Snapshot['generation'], i: number) => key(scope, 'part' + generation + i);

export async function loadMeetingSnapshot<T>(scope: string): Promise<T | null> {
  try {
    return await serialized(async () => {
      const current = await snapshot(scope);
      if (!current) return null;
      const chunks = await Promise.all(Array.from({ length: current.count }, (_, i) => getProtectedItem(part(scope, current.generation, i))));
      return chunks.some(chunk => chunk === null) ? null : JSON.parse(chunks.join('')) as T;
    });
  } catch {
    return null;
  }
}

export async function saveMeetingSnapshot(scope: string, data: unknown) {
  await serialized(async () => {
    const value = JSON.stringify(data);
    const chunks = Array.from(value).reduce<string[]>((parts, character, i) => {
      if (i % 450 === 0) parts.push('');
      parts[parts.length - 1] += character;
      return parts;
    }, []);
    if (chunks.length > 100) return;
    const previous = await snapshot(scope);
    const generation = previous?.generation === 'a' ? 'b' : 'a';
    await Promise.all(chunks.map((chunk, i) => setProtectedItem(part(scope, generation, i), chunk)));
    await setProtectedItem(key(scope, 'snapshot'), JSON.stringify({ generation, count: chunks.length }));
    if (previous) await Promise.all(Array.from({ length: previous.count }, (_, i) => removeProtectedItem(part(scope, previous.generation, i))));
  });
}

export async function clearMeetingSnapshot(scope: string) {
  await serialized(async () => {
    const current = await snapshot(scope);
    await removeProtectedItem(key(scope, 'snapshot'));
    if (current) await Promise.all(Array.from({ length: current.count }, (_, i) => removeProtectedItem(part(scope, current.generation, i))));
  });
}
