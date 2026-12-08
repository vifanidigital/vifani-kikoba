import { formulaOptions } from '../utils/shareOutFormulas';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

type RecordEntry = { id: string; meetingDate: string; sharesCount: number; amountPaid: number; socialFundPaid: number };
type DebtEntry = { id: string; principal: number; amountPaid: number; balance: number; dueDate: string | null; status: string };
type PaymentEntry = { id: string; date: string; type: string; amount: number; timing: string | null };
type FineEntry = { id: string; reason: string; amount: number; isPaid: boolean; createdAt: string };
type Finance = {
  shareOutFormula?: string; sharesCount: number; sharesValue: number; socialFundValue: number; papoMandatory: number;
  loanDebt: number; papoTopUpDebt: number; papoInterestDebt: number; papoInterestPaid: number;
  paidFines: number; unpaidFines: number; interestProfit: number; lateInterest: number;
  totalDebt: number; personalClaims: number; netPersonalClaims: number;
  shares: RecordEntry[]; loans: DebtEntry[]; topUps: DebtEntry[]; payments: PaymentEntry[]; fines: FineEntry[];
  interestDebts: { meetingDate: string; amount: number }[];
};
const titles: Record<string, string> = {
  LOAN_DISBURSEMENT: 'Mkopo uliotolewa', LOAN_REPAYMENT: 'Mtaji wa mkopo uliorejeshwa',
  LOAN_INTEREST_REPAYMENT: 'Riba ya mkopo iliyolipwa', PAPO_INTEREST: 'Riba ya Papo ya kikao',
  PAPO_TOPUP_DISBURSEMENT: 'Papo ya hiari iliyotolewa', PAPO_TOPUP_REPAYMENT: 'Mtaji wa Papo uliorejeshwa',
  PAPO_TOPUP_INTEREST_REPAYMENT: 'Riba ya marejesho ya Papo',
  PAID: 'Imelipwa', OVERDUE: 'Imechelewa', DISBURSED: 'Inadaiwa', ACTIVE: 'Inadaiwa',
  REPAYMENT_PENDING: 'Inasubiri uthibitisho wa marejesho', PENDING: 'Inasubiri kutolewa',
  REJECTED: 'Ilikataliwa', CANCELLED: 'Ilifutwa',
};

export const financeStatusLabel = (value: string) => titles[value] ?? 'Rekodi ya mkopo';

export const shillings = (value: number) => 'TZS ' + Number(value ?? 0).toLocaleString('sw-TZ');
export const financeDate = (value: string) => new Date(value).toLocaleDateString('sw-TZ', { timeZone: 'Africa/Dar_es_Salaam' });

export default function MemberFinanceSummary({ data, dark }: { data: Finance; dark: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const color = dark ? 'text-slate-100' : 'text-slate-900';
  const rows: [string, number][] = [
    ['Hisa (' + data.sharesCount + ')', data.sharesValue], ['Michango ya Jamii', data.socialFundValue],
    ['Riba ya Papo iliyolipwa', data.papoInterestPaid],
    ['Faida binafsi ya riba ya mkopo', data.interestProfit], ['Riba ya mkopo iliyoingia kwenye faida ya kikundi', data.lateInterest],
    ['Faini zilizolipwa', data.paidFines], ['Deni la mkopo mkubwa', data.loanDebt], ['Deni la Papo ya hiari', data.papoTopUpDebt],
    ...(data.papoMandatory > 0 ? [['Deni la Papo ya lazima', data.papoMandatory] as [string, number]] : []), ['Deni la riba ya Papo', data.papoInterestDebt],
    ['Faini zinazodaiwa', data.unpaidFines], ['Jumla ya madeni', data.totalDebt], ['Stahiki binafsi kabla ya mgao wa faida', data.personalClaims],
  ];
  const debts = (entries: DebtEntry[]) => entries.map(row => ({
    id: row.id, title: financeStatusLabel(row.status),
    detail: 'Mtaji ' + shillings(row.principal) + ' · Imelipwa ' + shillings(row.amountPaid) +
      ' · Salio ' + shillings(row.balance) + (row.dueDate ? ' · Mwisho ' + financeDate(row.dueDate) : ''),
  }));
  const sections = [
    { name: 'Hisa na Jamii kwa tarehe', items: (data.shares ?? []).map(row => ({
      id: row.id, title: financeDate(row.meetingDate),
      detail: row.sharesCount + ' hisa · ' + shillings(row.amountPaid) + ' · Jamii ' + shillings(row.socialFundPaid),
    })) },
    { name: 'Mikopo mikubwa', items: debts(data.loans ?? []) },
    { name: 'Papo ya hiari', items: debts(data.topUps ?? []) },
    { name: 'Madeni ya riba ya Papo', items: (data.interestDebts ?? []).map((row, index) => ({
      id: String(index), title: financeDate(row.meetingDate), detail: shillings(row.amount),
    })) },
    { name: 'Historia ya malipo', items: (data.payments ?? []).map(row => ({
      id: row.id, title: titles[row.type] ?? 'Malipo',
      detail: financeDate(row.date) + ' · ' + shillings(row.amount) + (row.timing === 'ON_TIME' ? ' · Kwa wakati' : row.timing === 'LATE' ? ' · Imechelewa' : ''),
    })) },
    { name: 'Faini', items: (data.fines ?? []).map(row => ({
      id: row.id, title: row.reason, detail: financeDate(row.createdAt) + ' · ' + shillings(row.amount) + (row.isPaid ? ' · Imelipwa' : ' · Inadaiwa'),
    })) },
  ];
  const formula = formulaOptions.find(option => option.id === data.shareOutFormula);
  return <View className="gap-1">
    {formula && <Text className={'mb-1 text-xs font-bold ' + color}>Mgawo wa mzunguko · {formula.name}</Text>}
    {rows.map(([label, value]) => <View key={label} className="flex-row justify-between gap-2 border-b border-slate-400/30 py-1.5">
      <Text className={'flex-1 text-xs ' + color}>{label}</Text>
      <Text className={'text-xs font-bold ' + color}>{shillings(value)}</Text>
    </View>)}
    <Text className={'my-2 font-bold ' + color}>{data.netPersonalClaims < 0 ? 'Mwanachama anadaiwa' : 'Salio la stahiki binafsi'} · {shillings(Math.abs(data.netPersonalClaims))}</Text>
    {sections.map(section => <View key={section.name} className="rounded-lg border border-slate-400/40 px-3">
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open === section.name }}
        onPress={() => setOpen(open === section.name ? null : section.name)} className="py-2.5">
        <Text className={'font-bold ' + color}>{section.name} ({section.items.length}) {open === section.name ? '▴' : '▾'}</Text>
      </Pressable>
      {open === section.name && (section.items.length ? section.items.map(row => <View key={row.id} className="border-t border-slate-400/30 py-2">
        <Text className={'text-xs font-bold ' + color}>{row.title}</Text>
        <Text className={'text-xs ' + color}>{row.detail}</Text>
      </View>) : <Text className={'pb-2 text-xs ' + color}>Hakuna rekodi.</Text>)}
    </View>)}
  </View>;
}
