import { randomUUID } from 'expo-crypto';
import { byMemberName } from '../utils/byMemberName';
import { useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { isAxiosError } from 'axios';
import { apiClient } from '../api/client';
import { FormTextInput } from './KeyboardForm';

const types = [
  ['LOAN_OUT', 'Toa mkopo mkubwa'], ['LOAN_IN', 'Rejesha mkopo mkubwa'], ['LOAN_INTEREST', 'Lipa riba ya mkopo mkubwa'], ['LOAN_MISSED', 'Hakurejesha · TZS 0'],
  ['PAPO_OUT', 'Toa Papo ya hiari'], ['PAPO_IN', 'Rejesha Papo ya hiari'], ['PAPO_INTEREST', 'Riba ya Papo'],
  ['FINE_PAID', 'Lipa faini iliyopo'], ['EXPENSE', 'Matumizi ya kikao'],
] as const;
type Kind = typeof types[number][0];
type Debt = { id: string; status?: string; userId: string; principalAmount?: number; amount?: number; reason?: string; balance?: number; first?: number; second?: number; secondRequired?: boolean };
type Data = { loans: Debt[]; papo: Debt[]; fines: Debt[]; events: { id: string; userId: string; type: string; amount: number; notes?: string | null; manualInterest?: boolean; timing?: 'ON_TIME' | 'LATE' | 'UNKNOWN' }[] };
const labels: Record<string, string> = {
  LOAN_MISSED: 'Hakurejesha mkopo',
  LOAN_DISBURSEMENT: 'Mkopo uliotolewa', LOAN_REPAYMENT: 'Marejesho ya mtaji wa mkopo', LOAN_INTEREST_REPAYMENT: 'Riba ya mkopo',
  PAPO_TOPUP_DISBURSEMENT: 'Papo iliyotolewa', PAPO_TOPUP_REPAYMENT: 'Marejesho ya mtaji wa Papo',
  PAPO_TOPUP_INTEREST_REPAYMENT: 'Riba ya marejesho ya Papo', PAPO_INTEREST: 'Riba ya Papo', HISTORICAL_EXPENSE: 'Matumizi', HISTORICAL_FINE: 'Malipo ya faini',
};

export default function HistoricalEvents({ date, members, hasPapo, refresh }: {
  date: string;
  members: { userId: string; fullName: string }[];
  hasPapo: boolean;
  refresh: () => Promise<void>;
}) {
  const path = '/shares/historical-meetings/' + date + '/events';
  const [data, setData] = useState<Data>();
  const [kind, setKind] = useState<Kind>();
  const [userId, setUserId] = useState('');
  const [debtId, setDebtId] = useState('');
  const [amount, setAmount] = useState('');
  const [timing, setTiming] = useState<'ON_TIME' | 'LATE'>();
  const [timingOpen, setTimingOpen] = useState(false);
  const interestRequestId = useRef<string | null>(null);
  const [reference, setReference] = useState('');
  const [title, setTitle] = useState('');
  const [includeSecond, setIncludeSecond] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [correction, setCorrection] = useState<{ id: string; date: string; amount: string; includeSecond?: boolean; issued: boolean; editAmount: boolean; manualInterest?: boolean } | null>(null);
  const correct = async () => {
    if (busy || !correction || (correction.editAmount && !correction.amount.trim())) return;
    setBusy(true); setMessage('');
    try {
      const { data: response } = await apiClient.put(path + '/' + encodeURIComponent(correction.id), {
        date: correction.date,
        ...(correction.editAmount ? { amount: Number(correction.amount.replace(',', '.')), includeSecond: correction.includeSecond } : {}),
      });
      setCorrection(null);
      setMessage(response.message);
      setData((await apiClient.get<Data>(path)).data);
      await refresh();
    } catch (error) {
      const detail = isAxiosError(error) ? error.response?.data?.error : undefined;
      setMessage(typeof detail === 'string' ? detail : 'Imeshindikana kusahihisha tukio.');
    } finally { setBusy(false); }
  };
  useEffect(() => {
    let active = true;
    apiClient.get<Data>(path).then(res => { if (active) setData(res.data); })
      .catch(() => { if (active) setMessage('Imeshindwa kupakia matukio ya kikao. Fungua tarehe tena.'); });
    return () => { active = false; };
  }, [path]);
  const loanPayment = kind === 'LOAN_IN' || kind === 'LOAN_INTEREST';
  const missed = kind === 'LOAN_MISSED';
  const pool = missed ? data?.loans : loanPayment ? data?.loans.filter(row => row.status !== 'PAID' && row.status !== 'REPAYMENT_PENDING') : kind === 'PAPO_IN' ? data?.papo : kind === 'FINE_PAID' ? data?.fines : undefined;
  const debts = pool?.filter(row => row.userId === userId);
  const selected = debts?.find(row => row.id === debtId);
  const interestOnly = kind === 'LOAN_INTEREST';
  const fixedZero = missed;
  const numeric = fixedZero ? 0 : Number(amount.replace(',', '.'));
  const canSave = Boolean(kind && userId && (interestOnly ? timing && numeric > 0 : reference.trim()) &&
    (fixedZero || amount.trim()) && Number.isFinite(numeric) && numeric >= 0 && (!pool || debtId));
  const save = async () => {
    if (busy || !canSave) return;
    setBusy(true);
    setMessage('');
    try {
      if (interestOnly) interestRequestId.current ??= randomUUID();
      await apiClient.post(path, { kind, userId, debtId, amount: numeric,
        ...(interestOnly ? { timing, requestId: interestRequestId.current } : { reference, title, includeSecond }),
      });
      interestRequestId.current = null;
      setTiming(undefined); setTimingOpen(false);
      setAmount(''); setReference(''); setDebtId(''); setTitle(''); setIncludeSecond(false);
      const { data: fresh } = await apiClient.get<Data>(path);
      setData(fresh);
      setMessage('Tukio limehifadhiwa kwa tarehe ' + date + '.');
      await refresh();
    } catch (error) {
      const detail = isAxiosError(error) ? error.response?.data?.error : undefined;
      setMessage(typeof detail === 'string' ? detail : 'Ombi halijakamilika. Hakiki orodha ya matukio.');
    } finally { setBusy(false); }
  };
  const chip = (key: string, label: string, chosen: boolean, onPress: () => void) => (
    <Pressable accessibilityRole="button" disabled={busy} key={key} onPress={onPress} className={chosen ? 'rounded-lg bg-teal-700 p-2' : 'rounded-lg border border-slate-500 p-2'}>
      <Text className="text-white">{label}</Text>
    </Pressable>
  );
  const input = 'rounded-lg bg-white p-3 text-slate-900';
  return <View className="my-3 rounded-xl bg-slate-900 p-3">
    <Text className="mb-2 font-bold text-white">Mikopo Papo na matukio ya kikao</Text>
    <Text className="mb-3 text-slate-300">Tarehe ya tukio {date}</Text>
    <View className="flex-row flex-wrap gap-2">{types.filter(([type]) => hasPapo || !type.startsWith('PAPO')).map(([type, label]) =>
      chip(type, label, type === kind, () => { setKind(type); setDebtId(''); setAmount(''); setIncludeSecond(false); setTiming(undefined); setTimingOpen(false); }),
    )}</View>
    {kind && <View className="mt-3 gap-2">
      <Text className="text-white">Chagua mwanachama</Text>
      <View className="flex-row flex-wrap gap-2">{byMemberName(members, member => member.fullName).map(member =>
        chip(member.userId, member.fullName, member.userId === userId, () => { setUserId(member.userId); setDebtId(''); }),
      )}</View>
      {userId && debts && <View className="flex-row flex-wrap gap-2">
        {debts.length === 0 && <Text className="text-white">Hakuna deni linaloweza kuchaguliwa tarehe hii.</Text>}
        {debts.map(row => chip(row.id, (row.reason ?? 'Mtaji') + ' TZS ' + Number(row.amount ?? row.principalAmount ?? 0).toLocaleString(),
          row.id === debtId, () => { setDebtId(row.id); if (row.amount !== undefined) setAmount(String(row.amount)); }))}
      </View>}
      {selected?.balance !== undefined && <Text className="text-white">Salio kabla ya malipo: TZS {selected.balance.toLocaleString()}</Text>}
      {loanPayment && selected && <Text className="text-white">Riba ya kwanza TZS {selected.first ?? 0} · Riba ya pili TZS {selected.second ?? 0} {selected.secondRequired ? '(lazima)' : '(hiari)'}</Text>}
      {kind === 'LOAN_IN' && selected && !selected.secondRequired && chip('optional', includeSecond ? 'Ondoa riba ya pili ya hiari' : 'Jumuisha riba ya pili ya hiari', includeSecond, () => setIncludeSecond(!includeSecond))}
      {missed && <Text className="text-white">Hakuna fedha iliyopokelewa. Salio la mkopo litaendelea kudaiwa.</Text>}
      {!fixedZero && <FormTextInput accessibilityLabel="Kiasi" placeholder={interestOnly ? 'Kiasi cha riba kilicholipwa (TZS)' : kind === 'LOAN_IN' ? 'Mtaji uliorejeshwa (0 ikiwa ni riba pekee)' : 'Kiasi (TZS)'} className={input} keyboardType="decimal-pad" value={amount} onChangeText={setAmount} editable={!busy} />}
      {kind === 'EXPENSE' && <FormTextInput accessibilityLabel="Maelezo ya matumizi" placeholder="Maelezo ya matumizi" value={title} className={input} onChangeText={setTitle} editable={!busy} />}
      {interestOnly ? <View>
        <Text className="mb-1 text-white">Muda wa malipo</Text>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: timingOpen }} disabled={busy}
          onPress={() => setTimingOpen(value => !value)} className="rounded-lg border border-slate-400 p-3">
          <Text className="font-bold text-white">{timing === 'ON_TIME' ? 'Ililipwa kwa wakati' : timing === 'LATE' ? 'Ililipwa kwa kuchelewa' : 'Chagua muda wa malipo'} {timingOpen ? '▴' : '▾'}</Text>
        </Pressable>
        {timingOpen && <View className="mt-1 gap-1">
          {chip('on-time', 'Kwa wakati · Faida ya mwanachama', timing === 'ON_TIME', () => { setTiming('ON_TIME'); setTimingOpen(false); })}
          {chip('late', 'Kwa kuchelewa · Faida ya kikundi', timing === 'LATE', () => { setTiming('LATE'); setTimingOpen(false); })}
        </View>}
      </View> : <FormTextInput accessibilityLabel="Rejea ya tukio"  placeholder="Rejea ya daftari, mfano K45/1" value={reference} className={input} onChangeText={setReference} editable={!busy} />}
      <Pressable accessibilityRole="button" disabled={busy || !canSave} onPress={() => void save()} className="self-start rounded-lg bg-teal-700 p-3">
        <Text className="font-bold text-white">{busy ? 'Inahifadhi...' : 'Hifadhi tukio'}</Text>
      </Pressable>
    </View>}
    {message ? <Text accessibilityRole="alert" className="mt-2 text-white">{message}</Text> : null}
    {data?.events.map(row => (
      <View key={row.id} className="mt-2 border-t border-slate-700 pt-2">
        <Text className="text-slate-200">
          {members.find(member => member.userId === row.userId)?.fullName ?? 'Mwanachama'} · {labels[row.type] ?? row.type} · TZS {row.amount.toLocaleString()}{row.notes ? ' · ' + row.notes : ''}
        </Text>
        {row.timing === 'ON_TIME' && <Text className="text-emerald-300">Kwa wakati · Faida ya mwanachama</Text>}
        {row.timing === 'LATE' && <Text className="text-amber-300">Imechelewa · Faida ya kikundi</Text>}
        {/^[a-f0-9]{64}$/.test(row.id) && ['LOAN_DISBURSEMENT', 'LOAN_REPAYMENT', 'LOAN_INTEREST_REPAYMENT'].includes(row.type) && (
          correction?.id === row.id ? <View className="mt-2 gap-2">
            <Text className="text-slate-200">{correction.issued ? 'Tarehe ya kutoa mkopo' : 'Tarehe halisi ya kupokea malipo'}</Text>
            <FormTextInput accessibilityLabel="Tarehe ya tukio la mkopo" placeholder="YYYY-MM-DD"  value={correction.date}
              onChangeText={value => {
                const digits = value.replace(/[^0-9]/g, '').slice(0, 8);
                setCorrection({ ...correction, date: [digits.slice(0, 4), digits.slice(4, 6), digits.slice(6)].filter(Boolean).join('-') });
              }} keyboardType="number-pad" className={input} />
            {!correction.issued && !correction.manualInterest && chip('edit-amount', correction.editAmount ? 'Badili tarehe pekee' : 'Sahihisha kiasi pia', correction.editAmount,
              () => setCorrection({ ...correction, editAmount: !correction.editAmount }))}
            {correction.editAmount && <FormTextInput accessibilityLabel="Kiasi cha mtaji"  placeholder="Kiasi cha mtaji" value={correction.amount} onChangeText={amount => setCorrection({ ...correction, amount })} keyboardType="decimal-pad" className={input} />}
            {!correction.issued && correction.editAmount && chip('correct-second', correction.includeSecond === undefined ? 'Riba ya pili: kama ilivyorekodiwa' : correction.includeSecond ? 'Riba ya pili: jumuisha' : 'Riba ya pili: usijumuishe', correction.includeSecond === true, () => setCorrection({ ...correction, includeSecond: correction.includeSecond === undefined ? true : correction.includeSecond ? false : undefined }))}
            <View className="flex-row flex-wrap gap-2">
              {chip('save-correction', 'Hifadhi marekebisho', true, () => void correct())}
              {chip('cancel-correction', 'Ghairi', false, () => setCorrection(null))}
            </View>
          </View> : <Pressable accessibilityRole="button" disabled={busy} className="mt-1 self-start py-2" onPress={() => setCorrection({
            id: row.id, date, amount: String(row.type === 'LOAN_INTEREST_REPAYMENT' ? 0 : row.amount),
            manualInterest: row.manualInterest, issued: row.type === 'LOAN_DISBURSEMENT', editAmount: row.type === 'LOAN_DISBURSEMENT',
          })}><Text className="font-bold text-teal-300">{row.type === 'LOAN_DISBURSEMENT' ? 'Sahihisha utoaji wa mkopo' : 'Hariri tarehe ya marejesho'}</Text></Pressable>
        )}
      </View>
    ))}

  </View>;
}
