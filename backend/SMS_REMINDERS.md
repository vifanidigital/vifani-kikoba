# Vikumbusho vya SMS kupitia NextSMS

Kwenye mazingira ya backend, weka `NEXTSMS_API_TOKEN` (API token kutoka akaunti ya NextSMS) na `NEXTSMS_SENDER_ID` (Sender ID iliyoidhinishwa na NextSMS, kama ilivyoandikwa kwenye akaunti). Kazi ya utumaji pia inahitaji `DATABASE_URL` ya backend. Weka thamani hizi kwenye Environment ya Render.

Baada ya ku-compile backend, jaribu kwa mpangilio huu:

1. Weka `NEXTSMS_TEST_PHONE` kuwa namba yako, kisha endesha `npm run reminders:sms -- --nextsms-test`. NextSMS huhakiki ombi bila kutuma SMS au kukata salio. Jaribio hili halitumii database.
2. Endesha `npm run reminders:sms -- --dry-run` kuona idadi ya vikumbusho vinavyostahili leo. Hii haisiliani na NextSMS wala kuandika rekodi za utumaji.
3. Ratibisha `npm run reminders:sms` kwenye Render kila siku saa 08:00 Afrika Mashariki kwa cron `0 5 * * *` (UTC).

Vikumbusho vinahusu michango siku tatu kabla ya kikao na asubuhi ya kikao, riba na marejesho ya mkopo mkubwa, Papo ya hiari siku ya mwisho na faini ambayo imevuka mwezi wa kalenda. Mfumo unachagua wanachama walio hai kutoka vikundi vyenye mzunguko ulio wazi.

NextSMS ikikubali ombi, mfumo huandika muda wa kukubaliwa. Hali ya kufika kwenye simu huonekana kwenye ripoti za NextSMS. Ombi lisilo na matokeo ya uhakika husimamishwa ili kuzuia kutuma mara mbili. Tumia reference iliyo kwenye logi kuangalia ripoti ya NextSMS kabla ya kufungua rekodi kwa jaribio jingine.

[Nyaraka za NextSMS](https://nextsms.co.tz/api-docs)
