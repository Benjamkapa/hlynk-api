import { db, pool } from '../dbms/mysql.js';
import { ulid } from 'ulid';
import { createNotification } from '../controllers/notifications.js';
import { sendBroadcastEmail } from '../utils/email.js';

async function activateFullExperience() {
  const args = process.argv.slice(2);
  if (args.length < 1) {
    console.log('Usage: node scripts/activate_trial_all.js <email1> [email2 ...] [days]');
    console.log('Examples:');
    console.log('  node scripts/activate_trial_all.js imkap@hlynk.co.ke');
    console.log('  node scripts/activate_trial_all.js a@x.com b@y.com 14');
    process.exit(1);
  }

  // Extract optional numeric days argument (default 14)
  let days = 14;
  const remainingArgs = [];
  for (const arg of args) {
    if (/^\d+$/.test(arg.trim())) {
      days = parseInt(arg.trim(), 10) || 14;
    } else {
      // Also support comma-separated emails
      for (const part of arg.split(',')) {
        const cleaned = part.trim();
        if (cleaned) remainingArgs.push(cleaned);
      }
    }
  }

  const emails = [...new Set(remainingArgs)];
  if (emails.length === 0) {
    console.error('❌ Please provide at least one user email.');
    process.exit(1);
  }

  let succeeded = 0;
  let failed = 0;

  try {
    for (const email of emails) {
      // 1. Find User & Tenant
      const [userRows] = await db.query(`
        SELECT u.id as userId, u.name, u.tenantId, t.businessName 
        FROM user u 
        JOIN tenant t ON u.tenantId = t.id 
        WHERE u.email = ?
      `, [email]);

      if (userRows.length === 0) {
        console.error(`\n❌ No user found with email: ${email}`);
        failed++;
        continue;
      }

      const { tenantId, businessName, userId, name: userName } = userRows[0];
      console.log(`\n🚀 Activating Full Experience for: ${businessName} (${email})`);

      const trialEndDate = new Date();
      trialEndDate.setDate(trialEndDate.getDate() + days);

      // 2. Set Subscription to MAX (Full Access) and TRIAL status
      // Status codes: 0 = ACTIVE, 1 = EXPIRED, 2 = TRIAL
      const [subRows] = await db.query(`SELECT id FROM subscription WHERE tenantId = ?`, [tenantId]);

      if (subRows.length > 0) {
        await db.query(`
          UPDATE subscription 
          SET planName = 'MAX', status = 2, trialEndDate = ?, endDate = NULL, updatedAt = NOW() 
          WHERE tenantId = ?
        `, [trialEndDate, tenantId]);
      } else {
        await db.query(`
          INSERT INTO subscription (id, tenantId, planName, status, trialEndDate, createdAt, updatedAt)
          VALUES (?, ?, 'MAX', 2, ?, NOW(), NOW())
        `, [ulid(), tenantId, trialEndDate]);
      }

      // 3. Clear any trial restrictions on Tenant
      await db.query(`UPDATE tenant SET isTrial = 0 WHERE id = ?`, [tenantId]);

      // 4. Log the action
      await db.query(`
        INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
        VALUES (?, ?, ?, 'Premium Trial Activated', 'System', ?, NOW())
      `, [ulid(), tenantId, userId, `Full system access (MAX plan) granted for ${days} days by script`]);

      console.log(`✅ Success! ${businessName} now has full access until ${trialEndDate.toLocaleString()}`);

      // 5. Send in-app + push notification
      const firstName = userName ? String(userName).trim().split(/\s+/)[0] : 'there';
      const notifTitle = `🎁 A December gift for ${businessName} — Full Pro is on us!`;
      const notifMessage = `Hey ${firstName}! Happy December 🎄 We just unlocked full Pro access for ${businessName} for free. Sell, take bookings & pocket every shilling this festive rush while it lasts!`;
      const notifSent = await createNotification({
        tenantId,
        title: notifTitle,
        message: notifMessage,
        type: 'success',
        data: { url: '/dashboard' },
        referenceId: tenantId,
        referenceType: 'trial_full_access',
      });
      console.log(notifSent ? `🔔 In-app & push notification sent.` : `⚠️ Failed to send in-app notification.`);

      // 6. Send email notification
      const emailMessage =
        `Happy December! 🎄🎁\n\n` +
        `December is officially here — and we wanted to kick off your festive season with a little gift from our family to yours.\n\n` +
        `We've just unlocked full Pro access on ${businessName} completely FREE, so you can sell, book clients, and cash in on the holiday rush without spending a cent on a subscription.\n\n` +
        `Here's what's wide open for you right now:\n` +
        `✨ Sell & get booked 24/7 — let customers buy and book ${businessName} online without endless DMs.\n` +
        `💸 Instant M-Pesa automation — fast payments, zero manual chasing.\n` +
        `📈 Real-time profit & stock tracking — know what's selling fast and what you're making every single day.\n` +
        `👥 Team & customer tools — keep everything running smoothly even on your busiest days.\n\n` +
        `Jump in today and squeeze every drop out of this free access while it lasts — ${businessName} deserves a massive December!\n\n` +
        `Want a quick 5-minute hand getting your items or booking link live? Just reply here or call / WhatsApp us on 0790 590 653 or 0750 954 980 — we'd love to help you set up.\n\n` +
        `Wishing you, ${firstName}, and everyone at ${businessName} an unforgettable, joyful, and super profitable December! 🎉🥂`;

      try {
        const emailRes = await sendBroadcastEmail({
          email,
          name: userName,
          businessName,
          title: notifTitle,
          message: emailMessage,
          type: 'success',
          actionUrl: 'https://hlynk.co.ke/login',
          actionText: 'Log Back In Now',
        });
        if (emailRes?.success) {
          console.log(`📧 Email sent to ${email}.`);
        } else {
          console.warn(`⚠️ Email not sent (${emailRes?.error || 'SMTP not configured'}).`);
        }
      } catch (emailErr) {
        console.warn(`⚠️ Email failed: ${emailErr.message}`);
      }

      succeeded++;
    }

    if (emails.length > 1) {
      console.log(`\n📊 Done: ${succeeded} succeeded, ${failed} failed.`);
    }

    if (pool) await pool.end();
    process.exit(failed > 0 && succeeded === 0 ? 1 : 0);
  } catch (err) {
    console.error('❌ Error:', err.message);
    if (pool) await pool.end();
    process.exit(1);
  }
}

activateFullExperience();
