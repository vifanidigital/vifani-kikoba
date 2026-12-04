import { ScrollView, Text, View } from 'react-native';
import { byMemberName } from '../utils/byMemberName';

type Entry = { id: string; fullName: string; sharesCount: number; amountPaid: number; socialFundPaid: number; papoInterest?: number };
const tzs = (amount: number) => amount.toLocaleString('en-TZ');

export default function MeetingContributionTable({ entries, dark }: { entries: Entry[]; dark: boolean }) {
  if (!entries.length) return null;
  const text = dark ? 'text-slate-100' : 'text-slate-900';
  const columns = ['Mwanachama', 'Idadi ya hisa', 'Hisa (TZS)', 'Jamii (TZS)', 'Riba ya Papo (TZS)'];
  const width = [160, 88, 106, 106, 118];
  return <ScrollView horizontal nestedScrollEnabled className="my-2 rounded-lg border border-slate-400/40">
    <View>
      <View className="flex-row bg-teal-800">
        {columns.map((label, index) => <Text key={label} style={{ width: width[index] }} className="px-2 py-3 text-xs font-bold text-white">{label}</Text>)}
      </View>
      {byMemberName(entries, row => row.fullName).map((row, index) => (
        <View key={row.id} className={'flex-row border-t border-slate-400/30 ' + (index % 2 ? (dark ? 'bg-slate-800' : 'bg-slate-100') : '')}>
          {[row.fullName, row.sharesCount, tzs(row.amountPaid), tzs(row.socialFundPaid), tzs(row.papoInterest ?? 0)].map((value, column) =>
            <Text key={columns[column]} style={{ width: width[column] }} className={'px-2 py-3 text-xs ' + text}>{value}</Text>)}
        </View>
      ))}
    </View>
  </ScrollView>;
}
