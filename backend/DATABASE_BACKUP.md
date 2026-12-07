# Nakala za database

Workflow ya Database backup hutengeneza nakala ya PostgreSQL kila siku saa 01:23 Afrika Mashariki. GitHub Actions huhifadhi faili lililosimbwa kwa siku 30.

## Kuwasha

1. Tengeneza ufunguo wa age kwenye kompyuta salama kwa `age-keygen -o vifani-backup-key.txt`. Hifadhi faili la ufunguo binafsi kwenye hifadhi salama tofauti na GitHub.
2. Kwenye Settings > Secrets and variables > Actions ya repo, ongeza secret ya `BACKUP_DATABASE_URL`. Tumia URL ya PostgreSQL inayofikika na runner, ikiwezekana direct connection ya akaunti yenye ruhusa za kusoma database nzima na TLS.
3. Kwenye Variables, weka `BACKUP_AGE_RECIPIENT` kuwa ufunguo wa umma unaoanza na `age1`.
4. Kwenye Actions > Database backup > Run workflow, chagua mode test kwanza. Hii hutumia PostgreSQL ya muda na kuthibitisha rekodi baada ya kusimba na kurejesha nakala.
5. Baada ya test kupita, tumia Run workflow tena ukichagua mode backup. Hakikisha artifact ya .age imehifadhiwa.

Repo inapokea nakala iliyosimbwa pekee. Nakala inajumuisha schema na data za database moja. Inatumia pg_dump 18, kwa hiyo toleo la seva lisizidi 18.

## Kujaribu kurejesha

Pakua artifact na utoe faili la .age. Tumia database mpya tupu ya majaribio. Weka `RESTORE_DATABASE_URL` kwenye mazingira ya shell na hakikisha inaelekeza kwenye database ya majaribio.

```bash
umask 077
age -d -i vifani-backup-key.txt -o vifani-postgres.dump vifani-postgres.dump.age
pg_restore --list vifani-postgres.dump
pg_restore --exit-on-error --single-transaction --no-owner --no-privileges   --dbname="$RESTORE_DATABASE_URL" vifani-postgres.dump
```

Hakiki rekodi muhimu na jaribu API dhidi ya database iliyorejeshwa. Futa nakala ya wazi kutoka sehemu ya majaribio ukimaliza. Hifadhi pia angalau nakala moja iliyosimbwa nje ya GitHub ikiwa unahitaji muda mrefu zaidi ya siku 30.
