// Test holiday campaigns against a single test email or preview the schedule
// Usage:
//   node scripts/test_campaign.js --list
//   node scripts/test_campaign.js --calendar [year]
//   node scripts/test_campaign.js <email> <campaign_id>
//   node scripts/test_campaign.js <email> --all
//   node scripts/test_campaign.js <email> --date YYYY-MM-DD

import { db, pool } from '../dbms/mysql.js';
import {
  CAMPAIGN_TEMPLATES,
  buildAnniversaryCampaign,
  getAnnualCampaignCalendar,
  getCampaignsForDate,
} from '../daemon/campaigns.js';
import { sendBroadcastEmail } from '../utils/email.js';
import { createNotification } from '../controllers/notifications.js';

const args = process.argv.slice(2);

if (args.length === 0 || args[0] === '--list') {
  console.log('\nAvailable Holiday & Milestone Campaigns:');
  for (const c of CAMPAIGN_TEMPLATES) {
    console.log(`  - ${c.id.padEnd(20)} | ${c.name}`);
  }
  console.log(`  - ${'anniversary'.padEnd(20)} | Provider Signup Anniversary (1st, 2nd, ...)`);
  console.log('\nUsage:');
  console.log('  node scripts/test_campaign.js --calendar [year]');
  console.log('  node scripts/test_campaign.js <email> <campaign_id>');
  console.log('  node scripts/test_campaign.js <email> --all');
  console.log('  node scripts/test_campaign.js <email> --date YYYY-MM-DD');
  process.exit(0);
}

if (args[0] === '--calendar') {
  const year = Number(args[1]) || new Date().getFullYear();
  console.log(`\n📅 Holiday Campaign Calendar for ${year}:`);
  console.table(getAnnualCampaignCalendar(year).map((e) => ({ date: e.date, id: e.id, name: e.name })));
  process.exit(0);
}

const email = args[0];
const targetArg = args[1] || 'jamhuri_day';
const dateArg = args[2];

let selectedCampaigns = [];
let includeAnniversary = false;
if (targetArg === '--all') {
  selectedCampaigns = CAMPAIGN_TEMPLATES;
  includeAnniversary = true;
} else if (targetArg === 'anniversary') {
  includeAnniversary = true;
} else if (targetArg === '--date') {
  if (!dateArg || !/^\d{4}-\d{2}-\d{2}$/.test(dateArg)) {
    console.error('❌ Please provide a valid date in YYYY-MM-DD format (e.g. --date 2026-12-25).');
    process.exit(1);
  }
  const probe = new Date(`${dateArg}T09:00:00Z`);
  const { ctx, campaigns } = getCampaignsForDate(probe);
  if (campaigns.length === 0) {
    console.log(`ℹ️ No holiday campaigns scheduled for ${ctx.ymd}.`);
    process.exit(0);
  }
  selectedCampaigns = campaigns;
} else {
  const found = CAMPAIGN_TEMPLATES.find((c) => c.id === targetArg);
  if (!found) {
    console.error(`❌ Unknown campaign "${targetArg}". Run with --list to see valid IDs.`);
    process.exit(1);
  }
  selectedCampaigns = [found];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  try {
    let name = '';
    let businessName = 'hlynk Partner';
    let tenantId = null;
    let joinedAt = null;

    try {
      const [rows] = await db.query(
        `SELECT u.name, u.tenantId, t.businessName, COALESCE(t.createdAt, u.createdAt) as joinedAt
         FROM user u
         LEFT JOIN tenant t ON u.tenantId = t.id
         WHERE u.email = ?
         LIMIT 1`,
        [email]
      );
      if (rows.length > 0) {
        name = rows[0].name || '';
        businessName = rows[0].businessName || businessName;
        tenantId = rows[0].tenantId || null;
        joinedAt = rows[0].joinedAt || null;
      }
    } catch {
      // Allow testing email even if DB isn't reachable
    }

    const campaignsToSend = [...selectedCampaigns];
    if (includeAnniversary) {
      const years = joinedAt
        ? Math.max(1, new Date().getFullYear() - new Date(joinedAt).getFullYear())
        : 1;
      campaignsToSend.push(buildAnniversaryCampaign({ businessName, years }));
    }

    let sentCount = 0;
    let failedCount = 0;

    for (let i = 0; i < campaignsToSend.length; i++) {
      const campaign = campaignsToSend[i];
      console.log(`\n🧪 [${i + 1}/${campaignsToSend.length}] "${campaign.name}" (${campaign.id}) -> ${email}`);
      console.log(`📌 Subject: ${campaign.title}`);

      if (tenantId) {
        const notifMsg = String(campaign.message || '').replace(/\{business\}/gi, businessName);
        const notifSent = await createNotification({
          tenantId,
          title: campaign.title,
          message: notifMsg,
          type: campaign.type,
        }).catch(() => false);
        console.log(notifSent ? `🔔 In-app & push notification sent.` : `⚠️ Skipped in-app notification.`);
      }

      const emailRes = await sendBroadcastEmail({
        email,
        name,
        businessName,
        title: campaign.title,
        greeting: campaign.greeting,
        message: campaign.message,
        type: campaign.type,
      });

      if (emailRes?.success) {
        sentCount++;
        console.log(`✅ Sent!`);
      } else {
        failedCount++;
        console.error(`❌ Email failed: ${emailRes?.error || emailRes?.reason || 'Unknown error'}`);
      }

      // Brief pause between bulk test emails so Brevo rate limiter stays happy
      if (i < campaignsToSend.length - 1) {
        await sleep(300);
      }
    }

    console.log(`\n📊 Finished: ${sentCount} sent, ${failedCount} failed.`);
    if (pool) await pool.end().catch(() => {});
    process.exit(failedCount > 0 && sentCount === 0 ? 1 : 0);
  } catch (err) {
    console.error('❌ Error:', err.message);
    if (pool) await pool.end().catch(() => {});
    process.exit(1);
  }
}

main();
