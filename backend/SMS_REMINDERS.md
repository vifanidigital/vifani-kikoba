# Vikumbusho vya SMS

Jenga backend, kisha ratibisha `npm run reminders:sms` nchini Tanzania saa 08:00 kila asubuhi. Ratiba ya UTC inayolingana ni `0 5 * * *`. Jaribu kwanza kwa `npm run reminders:sms -- --dry-run`. Jaribio huonyesha idadi ya vikumbusho, bila kutuma SMS au kuandika rekodi za utumaji.

Weka `SMS_REMINDER_ENDPOINT` na `SMS_REMINDER_TOKEN` kwenye mazingira ya kazi iliyoratibiwa. Endpoint ya HTTPS ipokee POST yenye JSON `{ "to": "+255...", "message": "..." }`, kichwa cha `Authorization: Bearer …`, na `Idempotency-Key`. Kiunganishi cha mtoa SMS kitumie ufunguo huo kuzuia ujumbe kurudiwa hata ombi likirudiwa baada ya kukatika. Jibu la 2xx litatambuliwa kama kukubali kutuma ujumbe.

Ratiba hutumia saa za Afrika Mashariki. Inatafuta michango siku tatu kabla ya kikao na asubuhi ya kikao, riba ya mkopo na ukomo wa marejesho siku zinazodaiwa, Papo ya hiari siku ya mwisho, na faini mara moja baada ya kukaa zaidi ya mwezi wa kalenda. Vikundi vilivyofunga mzunguko na wanachama wasio hai vinatengwa. Ujumbe unaelekeza mwanachama kwenye app kupata kiasi chake.
