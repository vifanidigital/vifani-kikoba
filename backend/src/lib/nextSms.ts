const baseUrl = 'https://messaging-service.co.tz/api/sms/v2';

export type NextSmsConfig = { token: string; sender: string };

export async function submitNextSms(
  config: NextSmsConfig, phone: string, message: string, reference: string, test = false,
): Promise<'accepted' | 'rejected'> {
  const response = await fetch(baseUrl + (test ? '/test/text/single' : '/text/single'), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + config.token,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: config.sender, to: phone.replace(/^\+/, ''), text: message, reference }),
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
  });

  if ([400, 401, 403, 422, 429].includes(response.status)) return 'rejected';
  if (!response.ok) throw Error('NextSMS request outcome could not be verified.');

  const body = await response.json() as {
    messages?: { messageId?: string | number; status?: { groupName?: string; name?: string } }[];
  };
  const result = body?.messages?.[0];
  const group = result?.status?.groupName;
  if (group === 'REJECTED' || result?.status?.name === 'FAILED_NOT_ENOUGH_CREDITS') return 'rejected';
  if (result?.messageId && (group === 'PENDING' || group === 'DELIVERED')) return 'accepted';
  throw Error('NextSMS did not confirm acceptance.');
}

function smsPlainText(value: string) {
  // This subset of GSM-7 uses one septet per character.
  return value.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9 .,!?;:'"()@%/+-]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

export function formatReminderSms(group: string, message: string, reason?: string) {
  const name = smsPlainText(group).slice(0, 32).trim() || 'kikundi chako';
  const base = 'Habari, salamu kutoka ' + name + '. ' + smsPlainText(message);
  const label = reason && smsPlainText(reason);
  return (base + (label ? ' Sababu: ' + label : '')).slice(0, 160).trimEnd();
}
