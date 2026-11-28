// Extend trial period for a tenant identified by user email
// Usage:
//   node scripts/extend_trial.js <email> [days]
//   npm run sub:trial <email> [days]
// Default days: 14

import { db, pool } from '../dbms/mysql.js';
import { ulid } from 'ulid';
import { createNotification } from '../controllers/notifications.js';

const args = process.argv.slice(2);
const email = args[0];
const days = Number(args[1] ?? 14);

if (!email || !email.includes('@')) {
  console.error('Usage: node scripts/extend_trial.js <email> [days]');
  process.exit(1);
}
if (isNaN(days) || days <= 0) {
  console.error('❌ Days must be a positive number');
  process.exit(1);
}

async function main() {
  try {
    // Look up tenant via the user table (tenant has no email column)
    const [users] = await db.query(
      `SELECT u.tenantId, u.name, t.businessName, t.slug
       FROM user u
       LEFT JOIN tenant t ON u.tenantId = t.id
       WHERE u.email = ?
       LIMIT 1`,
      [email]
    );

    if (users.length === 0) {
      console.error(`❌ No user found with email "${email}"`);
      if (pool) await pool.end();
      process.exit(1);
    }

    const { tenantId, name: userName, businessName } = users[0];
    console.log(`\n🔍 Found: ${businessName || 'Business'} (User: ${userName || email}, Tenant ID: ${tenantId})`);

    // Calculate new end date from NOW (not from existing expiry — trial reset)
    const now = new Date();
    const newEndDate = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

    // Set tenant as trial
    await db.query(`UPDATE tenant SET isTrial = 1, updatedAt = NOW() WHERE id = ?`, [tenantId]);

    // Update or create subscription record
    const [subs] = await db.query(
      `SELECT * FROM subscription WHERE tenantId = ? LIMIT 1`,
      [tenantId]
    );

    if (subs.length === 0) {
      await db.query(
        `INSERT INTO subscription (id, tenantId, planName, status, startDate, endDate, isTrial, createdAt, updatedAt)
         VALUES (?, ?, 'TRIAL', 0, NOW(), ?, 1, NOW(), NOW())`,
        [ulid(), tenantId, newEndDate]
      );
    } else {
      await db.query(
        `UPDATE subscription
         SET planName = 'TRIAL', status = 0, startDate = NOW(), endDate = ?, isTrial = 1, updatedAt = NOW()
         WHERE tenantId = ?`,
        [newEndDate, tenantId]
      );
    }

    console.log(`✅ Success! Trial for "${email}" set to ${days} days from now.`);
    console.log(`📦 Plan:       Trial (TRIAL)`);
    console.log(`📡 Status:     ACTIVE (0)`);
    console.log(`📅 New Expiry: ${newEndDate.toISOString().slice(0, 19).replace('T', ' ')}`);

    // Notify the tenant
    await createNotification({
      tenantId,
      title: `🎉 Trial Extended!`,
      message: `Your trial period has been extended by ${days} day${days !== 1 ? 's' : ''}. New expiry: ${newEndDate.toDateString()}.`,
      type: 'success',
      data: { url: '/dashboard/subscription' }
    }).catch(() => {});

    if (pool) await pool.end();
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Error extending trial:', err.message);
    if (pool) await pool.end();
    process.exit(1);
  }
}

main();
