ALTER TABLE "Group" ADD COLUMN "shareOutFormula" TEXT NOT NULL DEFAULT 'KIKOBA_EQUAL_V1';

CREATE TABLE "SmsReminder" (
    "id" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "leasedUntil" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SmsReminder_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SmsReminder_createdAt_idx" ON "SmsReminder"("createdAt");
