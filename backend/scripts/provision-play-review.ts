import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../src/lib/prisma';
import { normalizeTzPhone } from '../src/routes/auth';

const reviewGroupId = '0f5b1353-2f70-493c-ae9b-16da23b85554';
const raw = z.object({
  chairPhone: z.string(), memberPhone: z.string(),
  chairPin: z.string().regex(/^\d{6}$/), memberPin: z.string().regex(/^\d{6}$/),
});

async function main() {
  if (!process.argv.includes('--provision')) throw new Error('Run with --provision and enter two test accounts.');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const settings = raw.parse(JSON.parse(input));
  const chairPhone = normalizeTzPhone(settings.chairPhone);
  const memberPhone = normalizeTzPhone(settings.memberPhone);
  if (chairPhone === memberPhone || settings.chairPin === settings.memberPin) {
    throw new Error('Use different test phone numbers and PINs.');
  }
  const accounts = [
    { fullName: 'Mwenyekiti wa Mfano', phone: chairPhone, role: 'CHAIRPERSON', pinHash: await bcrypt.hash(settings.chairPin, 12) },
    { fullName: 'Mwanachama wa Mfano', phone: memberPhone, role: 'MEMBER', pinHash: await bcrypt.hash(settings.memberPin, 12) },
  ];
  const variants = accounts.flatMap(({ phone }) => [phone, '+' + phone, '00' + phone, phone.slice(3), '0' + phone.slice(3)]);
  const now = new Date();
  await prisma.$transaction(async tx => {
    if (await tx.group.findUnique({ where: { id: reviewGroupId }, select: { id: true } })) {
      throw new Error('The review group already exists. Keep the credentials originally supplied.');
    }
    if (await tx.user.count({ where: { phone: { in: variants } } })) {
      throw new Error('A test phone is already registered. Use an unused number you control.');
    }
    const group = await tx.group.create({ data: {
      id: reviewGroupId, name: 'Vifani Jamii - Kikundi cha Mfano', groupType: 'KIKOBA',
      subscriptionStatus: 'ACTIVE', paidUntil: new Date(now.getTime() + 90 * 86400000),
      trialEndsAt: now, smsRemindersEnabled: false, requireGuarantor: false,
      announcement: 'Hii ni taarifa ya mfano kwa ajili ya ukaguzi wa app.',
      announcementPublishedAt: now, cycleStartedAt: now,
    } });
    for (const { role, ...account } of accounts) {
      const user = await tx.user.create({ data: { ...account, isVerified: true } });
      await tx.groupMember.create({ data: { userId: user.id, groupId: group.id, role } });
      if (role === 'CHAIRPERSON') {
        await tx.shareRecord.create({ data: {
          groupId: group.id, userId: user.id, meetingDate: now,
          sharesCount: 4, amountPaid: 20000, socialFundPaid: 2000,
        } });
      }
    }
  }, { isolationLevel: 'Serializable', maxWait: 10000, timeout: 30000 });
  console.log('Review group created. SMS is off and access is valid for 90 days.');
}

main().catch(() => {
  console.error('Could not create the review group. Verify two unused test numbers and two distinct six-digit PINs.');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
