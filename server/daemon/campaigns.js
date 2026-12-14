import cron from 'node-cron';
import { ulid } from 'ulid';
import { db } from '../dbms/mysql.js';
import { createNotification, sendBroadcastToAll } from '../controllers/notifications.js';
import { sendBroadcastEmail } from '../utils/email.js';

// ── Date helpers (Africa/Nairobi EAT) ────────────────────────────────────────

function formatMD(month, day) {
  return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function getEatDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    md: `${map.month}-${map.day}`,
    ymd: `${map.year}-${map.month}-${map.day}`,
  };
}

/** Gregorian Easter Sunday for any year */
function getEasterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function addUtcDays(date, days) {
  const d = new Date(date.getTime());
  d.setUTCDate(d.getUTCDate() + days);
  return formatMD(d.getUTCMonth() + 1, d.getUTCDate());
}

/** Nth weekday of a month (weekday: 0=Sun..6=Sat, nth: 1-based) */
function getNthWeekdayOfMonth(year, month, weekday, nth) {
  const firstDay = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const offset = (weekday - firstDay + 7) % 7;
  const day = 1 + offset + (nth - 1) * 7;
  return formatMD(month, day);
}

/** Check Islamic Umm al-Qura calendar month/day in Africa/Nairobi */
function getIslamicMD(date) {
  const parts = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', {
    timeZone: 'Africa/Nairobi',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.month}-${map.day}`;
}

/** Check Chinese lunisolar calendar month/day in Africa/Nairobi */
function getChineseMD(date) {
  const parts = new Intl.DateTimeFormat('en-u-ca-chinese', {
    timeZone: 'Africa/Nairobi',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.month}-${map.day}`;
}

// Verified Diwali dates (lunisolar Hindu calendar)
const DIWALI_DATES = {
  2026: '11-08',
  2027: '10-29',
  2028: '10-17',
  2029: '11-05',
  2030: '10-26',
};

// ── Permanent Kenyan & Worldwide Holiday Campaign Catalog ────────────────────

export const CAMPAIGN_TEMPLATES = [
  {
    id: 'new_year',
    name: "New Year's Day",
    type: 'success',
    match: ({ md }) => md === '01-01',
    title: "🚀 Happy New Year! Start Strong with Real Numbers on hlynk",
    greeting: "Happy New Year, {name}! 🥳🚀",
    message:
      `Wishing {business} a focused, thriving, and highly profitable year ahead!\n\n` +
      `Start Day 1 with complete control over your business:\n\n` +
      `• 📦 Audit your stock & enable low-stock alerts so best-sellers never run dry.\n` +
      `• 📊 Log every sale & expense to see your real take-home profit live.\n` +
      `• 🔗 Share your public hlynk store or booking link so clients reach you 24/7.\n\n` +
      `Jump in today and set the pace for your biggest year yet! ✨`,
  },
  {
    id: 'chinese_new_year',
    name: 'Lunar / Chinese New Year',
    type: 'info',
    match: ({ date }) => getChineseMD(date) === '1-1',
    title: "🧧 Happy Lunar New Year — Fresh Momentum for Your Business!",
    greeting: "Happy Lunar New Year, {name}! 🧧✨",
    message:
      `May this new cycle bring fresh opportunities, loyal customers, and booming growth to {business}!\n\n` +
      `• 🛍️ Keep your product & unit catalog fresh for new shoppers.\n` +
      `• 📲 Accept seamless M-Pesa payments with automatic tracking.\n` +
      `• 📈 Watch your daily profit numbers grow in real time.`,
  },
  {
    id: 'valentines_day',
    name: "Valentine's Day",
    type: 'success',
    match: ({ md }) => md === '02-14',
    title: "❤️ Happy Valentine's Day — Turn Today's Rush Into Instant Sales!",
    greeting: "Happy Valentine's Day, {name}! ❤️🌹",
    message:
      `Today is one of the biggest gifting, pampering, and getaway days of the year — let's help {business} capture every single shilling!\n\n` +
      `• 📱 Drop your store or booking link on WhatsApp Status & Instagram right now.\n` +
      `• 💸 Accept fast M-Pesa payments with relatable Kenyan pickup codes.\n` +
      `• ⚡ Track every peak-day order and profit margin in seconds.`,
  },
  {
    id: 'womens_day',
    name: "International Women's Day",
    type: 'info',
    match: ({ md }) => md === '03-08',
    title: "💐 Celebrating Women Building Unstoppable Businesses on hlynk",
    greeting: "Happy Women's Day, {name}! 💐👑",
    message:
      `Today we celebrate the visionary women entrepreneurs, founders, and teams powering businesses across Kenya and around the world!\n\n` +
      `• ✨ Keep building {business} with confidence.\n` +
      `• 📲 Let hlynk simplify your daily sales, stock, bookings & M-Pesa tracking.\n` +
      `• 🚀 Share your business link and keep winning every single day.`,
  },
  {
    id: 'eid_al_fitr',
    name: 'Eid al-Fitr',
    type: 'success',
    match: ({ date }) => getIslamicMD(date) === '10-1',
    title: "🌙 Eid Mubarak! Wishing You Joy, Blessings & Booming Business",
    greeting: "Eid Mubarak, {name}! 🌙✨",
    message:
      `As families and communities come together to celebrate Eid al-Fitr, may {business} and your home be filled with baraka, peace, and abundance!\n\n` +
      `• 🛍️ Keep your store & booking link active for festive shoppers & guests.\n` +
      `• 💸 Let M-Pesa automation track every payment while you celebrate.\n` +
      `• 📊 Check your live dashboard anytime from your phone.`,
  },
  {
    id: 'good_friday',
    name: 'Good Friday',
    type: 'info',
    match: ({ year, md }) => md === addUtcDays(getEasterSunday(year), -2),
    title: "✨ Wishing You a Peaceful Easter Weekend — Keep Your Link Open 24/7",
    greeting: "Happy Easter Weekend, {name}! ✨🕊️",
    message:
      `Wishing you and everyone at {business} a peaceful Good Friday and a refreshing long weekend!\n\n` +
      `• 🔗 Your hlynk store & stay booking link keeps working 24/7 even while you rest.\n` +
      `• 📲 Orders, bookings, and M-Pesa confirmations stay neatly logged for you.\n` +
      `• 🎉 Share your link on WhatsApp Status for holiday travellers & shoppers.`,
  },
  {
    id: 'easter_sunday',
    name: 'Easter Sunday',
    type: 'success',
    match: ({ year, md }) => md === addUtcDays(getEasterSunday(year), 0),
    title: "🐣 Happy Easter! Joy, Renewal & Strong Growth Ahead",
    greeting: "Happy Easter, {name}! 🐣🌷",
    message:
      `Wishing you, your team, and all of {business}'s customers a joyful Easter Sunday filled with warmth, gratitude, and fresh energy!\n\n` +
      `• ☀️ Enjoy the celebration with family & friends.\n` +
      `• 💼 Your store & booking page remain open 24/7 whenever customers are ready.`,
  },
  {
    id: 'easter_monday',
    name: 'Easter Monday',
    type: 'info',
    match: ({ year, md }) => md === addUtcDays(getEasterSunday(year), 1),
    title: "☀️ Happy Easter Monday — Ready for a Strong Week Ahead",
    greeting: "Happy Easter Monday, {name}! ☀️🚀",
    message:
      `Hope you had a wonderful Easter weekend! As a fresh week kicks off for {business}:\n\n` +
      `• 📊 Review your weekend sales & profit trajectory on your dashboard.\n` +
      `• 📦 Restock any fast-moving items before the week gets busy.\n` +
      `• 📲 Follow up on pending orders & bookings in one tap.`,
  },
  {
    id: 'labour_day',
    name: 'Labour Day',
    type: 'info',
    match: ({ md }) => md === '05-01',
    title: "🛠️ Happy Labour Day — Honoring Hard Work & Smart Operations",
    greeting: "Happy Labour Day, {name}! 🛠️💪",
    message:
      `Today we salute every business owner, cashier, manager, rider, and team member putting in the hustle every single day!\n\n` +
      `• 👥 Empower your staff with clear roles & permissions.\n` +
      `• 💸 Automate M-Pesa tracking and eliminate manual guesswork.\n` +
      `• 📈 Let hlynk do the heavy lifting for {business}.`,
  },
  {
    id: 'mothers_day',
    name: "Mother's Day",
    type: 'success',
    match: ({ year, md }) => md === getNthWeekdayOfMonth(year, 5, 0, 2),
    title: "🌸 Happy Mother's Day — Celebrate & Capture Last-Minute Gift Orders!",
    greeting: "Happy Mother's Day, {name}! 🌸💐",
    message:
      `Today is huge for gifts, treats, salon pampering, dining, and family getaways!\n\n` +
      `• 📱 Share your {business} store or booking link on WhatsApp right now.\n` +
      `• ⚡ Let last-minute shoppers browse, book & pay in seconds.\n` +
      `• 🎁 Wishing a warm, joyful Mother's Day to all mothers in your life!`,
  },
  {
    id: 'eid_al_adha',
    name: 'Eid al-Adha',
    type: 'success',
    match: ({ date }) => getIslamicMD(date) === '12-10',
    title: "🕌 Eid al-Adha Mubarak! Warm Wishes from hlynk",
    greeting: "Eid al-Adha Mubarak, {name}! 🕌✨",
    message:
      `May this blessed occasion bring peace, generosity, and lasting prosperity to you, your family, and everyone at {business}!\n\n` +
      `• 🛍️ Keep your store & booking page live for holiday customers.\n` +
      `• 📊 Track every order & payment smoothly from your phone.`,
  },
  {
    id: 'africa_day',
    name: 'Africa Day',
    type: 'info',
    match: ({ md }) => md === '05-25',
    title: "🌍 Happy Africa Day — Celebrating African Enterprise & Innovation!",
    greeting: "Happy Africa Day, {name}! 🌍🔥",
    message:
      `We're proud to power ambitious entrepreneurs like {business} building the future of African commerce!\n\n` +
      `• 🚀 Sell online & in-person with modern POS & booking tools.\n` +
      `• 💸 Seamless M-Pesa automation built for how Africa does business.\n` +
      `• 📈 Keep growing and inspiring your community!`,
  },
  {
    id: 'madaraka_day',
    name: 'Madaraka Day (Kenya)',
    type: 'success',
    match: ({ md }) => md === '06-01',
    title: "🇰🇪 Happy Madaraka Day! Powering Independent Kenyan Businesses",
    greeting: "Happy Madaraka Day, {name}! 🇰🇪🎉",
    message:
      `Today we celebrate Kenyan self-reliance and the unstoppable hustle of local business owners driving our economy forward!\n\n` +
      `• 🔗 Share your {business} store or stay link across WhatsApp & Instagram.\n` +
      `• 📲 Let holiday shoppers and travellers order and pay via M-Pesa anytime.\n` +
      `• 📊 Stay in full control of every shilling from your dashboard.`,
  },
  {
    id: 'fathers_day',
    name: "Father's Day",
    type: 'info',
    match: ({ year, md }) => md === getNthWeekdayOfMonth(year, 6, 0, 3),
    title: "👔 Happy Father's Day from hlynk!",
    greeting: "Happy Father's Day, {name}! 👔🎉",
    message:
      `Celebrating every father, mentor, and business builder today!\n\n` +
      `• 📱 Make sure your {business} link is live on your WhatsApp Status for weekend gift shoppers.\n` +
      `• ✨ Enjoy a wonderful celebration with the people who matter most.`,
  },
  {
    id: 'mazingira_day',
    name: 'Mazingira / Utamaduni Day (Kenya)',
    type: 'info',
    match: ({ md }) => md === '10-10',
    title: "🌿 Happy Mazingira Day — Celebrating Culture & Sustainable Business",
    greeting: "Happy Mazingira Day, {name}! 🌿🇰🇪",
    message:
      `Go greener and sharper this holiday with {business} on hlynk!\n\n` +
      `• 🧾 Send clean digital receipts & track M-Pesa logs paperlessly.\n` +
      `• ☁️ Keep your inventory, bookings, and profit records safely in the cloud.\n` +
      `• 🌍 Wishing you a refreshing and productive holiday!`,
  },
  {
    id: 'mashujaa_day',
    name: 'Mashujaa Day (Kenya)',
    type: 'success',
    match: ({ md }) => md === '10-20',
    title: "🇰🇪 Happy Mashujaa Day — Saluting Everyday Business Heroes!",
    greeting: "Happy Mashujaa Day, {name}! 🇰🇪🏆",
    message:
      `Every entrepreneur opening their doors, serving clients, and creating opportunities is a true shujaa!\n\n` +
      `• ⚡ Keep your {business} link active today so customers browse, order & pay in seconds.\n` +
      `• 📈 Celebrate your wins and watch your numbers grow on hlynk.`,
  },
  {
    id: 'diwali',
    name: 'Diwali',
    type: 'success',
    match: ({ year, md }) => DIWALI_DATES[year] === md,
    title: "🪔 Happy Diwali! Wishing Your Business Light, Joy & Prosperity",
    greeting: "Shubh Diwali, {name}! 🪔✨",
    message:
      `May this Festival of Lights bring abundance, bright opportunities, and record sales to {business} and your family!\n\n` +
      `• 🎁 Share your store link for festive gifting & celebrations.\n` +
      `• 💸 Enjoy effortless M-Pesa tracking and real-time profit insights.`,
  },
  {
    id: 'singles_day',
    name: '11.11 Mega Sale Day',
    type: 'info',
    match: ({ md }) => md === '11-11',
    title: "⚡ 11.11 Sale Day — Drop a Flash Deal Using Your hlynk Link!",
    greeting: "Happy 11.11 Sale Day, {name}! ⚡🛍️",
    message:
      `It's 11.11 — one of the biggest online shopping days worldwide!\n\n` +
      `• 🔥 Run a quick 24-hour flash offer on {business}'s best-sellers.\n` +
      `• 🔗 Post your hlynk store or booking link on WhatsApp, TikTok & Instagram.\n` +
      `• 💸 Watch automated M-Pesa orders and pickup codes roll in live.`,
  },
  {
    id: 'black_friday',
    name: 'Black Friday',
    type: 'success',
    match: ({ year, md }) => {
      const fourthThu = getNthWeekdayOfMonth(year, 11, 4, 4);
      const thuDay = Number(fourthThu.split('-')[1]);
      return md === formatMD(11, thuDay + 1);
    },
    title: "🖤 Black Friday Is Here — Turn Traffic Into Instant Orders on hlynk!",
    greeting: "Happy Black Friday, {name}! 🖤🔥",
    message:
      `Black Friday is officially live — time to turn today's shopping surge into real revenue for {business}!\n\n` +
      `• 🚀 Share your public hlynk store or stay link across WhatsApp, TikTok & Instagram.\n` +
      `• 💸 Let buyers pay fast via M-Pesa with automatic Kenyan pickup codes.\n` +
      `• 📊 Watch real-time stock deductions and profit margins in your dashboard.`,
  },
  {
    id: 'cyber_monday',
    name: 'Cyber Monday',
    type: 'info',
    match: ({ year, md }) => {
      const fourthThu = getNthWeekdayOfMonth(year, 11, 4, 4);
      const thuDay = Number(fourthThu.split('-')[1]);
      return md === formatMD(11, thuDay + 4);
    },
    title: "💻 Cyber Monday — Last Push for Weekend Online Buyers!",
    greeting: "Happy Cyber Monday, {name}! 💻⚡",
    message:
      `Capture online buyers extending their weekend shopping today!\n\n` +
      `• 🔗 Share your direct {business} store & booking link right now.\n` +
      `• 📲 Fast checkout, instant M-Pesa confirmation, zero friction.`,
  },
  {
    id: 'december_kickoff',
    name: 'December Festive Season Kickoff',
    type: 'success',
    match: ({ md }) => md === '12-01',
    title: "🎄 Make This December Your Biggest Month Yet with hlynk",
    greeting: "Happy 1st of December, {name}! 🎄🎁",
    message:
      `The December rush is officially on — and every sale, booking, and M-Pesa shilling counts for {business}!\n\n` +
      `• 🔗 Share your public store or booking link so clients shop & book 24/7.\n` +
      `• 💸 Accept fast M-Pesa payments with automatic tracking & pickup codes.\n` +
      `• 📊 Watch your real profit, fast-moving stock, and expenses in real time.\n\n` +
      `Wishing you a joyful, busy, and highly profitable festive season! 🎉🥂`,
  },
  {
    id: 'jamhuri_day',
    name: 'Jamhuri Day (Kenya)',
    type: 'success',
    match: ({ md }) => md === '12-12',
    title: "🇰🇪 Happy Jamhuri Day! Celebrating Independence & Kenyan Enterprise",
    greeting: "Happy Jamhuri Day, {name}! 🇰🇪🎉",
    message:
      `We're proud to stand with Kenyan businesses like {business} making things happen every single day!\n\n` +
      `• 🔗 Keep your hlynk store & booking link front and center this festive holiday.\n` +
      `• 📲 Let clients browse, book & pay via M-Pesa effortlessly.\n` +
      `• 🚀 Wishing you a proud, celebratory, and profitable Jamhuri Day!`,
  },
  {
    id: 'christmas_eve',
    name: 'Christmas Eve',
    type: 'info',
    match: ({ md }) => md === '12-24',
    title: "✨ Christmas Eve — Capture Last-Minute Shoppers Effortlessly!",
    greeting: "Happy Christmas Eve, {name}! ✨🎄",
    message:
      `Last-minute shoppers and holiday travellers are out in full force today!\n\n` +
      `• 📱 Drop your {business} store or stay link on WhatsApp Status right now.\n` +
      `• ⚡ Let clients check availability, order, and pay in seconds.\n` +
      `• 🎁 Wishing you a joyful evening ahead!`,
  },
  {
    id: 'christmas_day',
    name: 'Christmas Day',
    type: 'success',
    match: ({ md }) => md === '12-25',
    title: "🎄 Merry Christmas from the Entire hlynk Family!",
    greeting: "Merry Christmas, {name}! 🎄✨",
    message:
      `Thank you for trusting hlynk to power {business} this year — we are truly grateful to have you with us!\n\n` +
      `• 🥂 Enjoy warmth, laughter, and great company with your loved ones today.\n` +
      `• 🛍️ Your online store & booking link stay active 24/7 in the background.\n` +
      `• 📲 Automated M-Pesa & pickup codes keep orders organized until you're back.`,
  },
  {
    id: 'boxing_day',
    name: 'Boxing Day',
    type: 'info',
    match: ({ md }) => md === '12-26',
    title: "🎁 Happy Boxing Day — Launch a Post-Christmas Clearance on hlynk!",
    greeting: "Happy Boxing Day, {name}! 🎁🔥",
    message:
      `Turn festive momentum into extra sales today for {business}!\n\n` +
      `• 🏷️ Launch a quick Boxing Day special or bundle in Inventory.\n` +
      `• 🔗 Share your store link across WhatsApp & Instagram.\n` +
      `• 📊 Track every shilling and profit margin live from your phone.`,
  },
  {
    id: 'new_years_eve',
    name: "New Year's Eve",
    type: 'success',
    match: ({ md }) => md === '12-31',
    title: "🥂 Happy New Year's Eve — Review Your Year & Toast to Bigger Growth!",
    greeting: "Happy New Year's Eve, {name}! 🥂🎆",
    message:
      `Before the midnight countdown begins, take a moment to celebrate everything you built at {business} this year!\n\n` +
      `• 📊 Open Reports & Dashboard on hlynk to see your year's wins.\n` +
      `• 🚀 Thank you for growing with us — get ready for an even bigger, smarter year ahead!`,
  },
];

/**
 * Return all matching campaigns for a given Date (evaluated in Africa/Nairobi).
 */
export function getCampaignsForDate(date = new Date()) {
  const ctx = { ...getEatDateParts(date), date };
  return {
    ctx,
    campaigns: CAMPAIGN_TEMPLATES.filter((c) => {
      try {
        return c.match(ctx);
      } catch {
        return false;
      }
    }),
  };
}

/**
 * Preview every campaign date for a given calendar year (helpful for CLI checks / admin preview).
 */
export function getAnnualCampaignCalendar(year = new Date().getFullYear()) {
  const events = [];
  for (let month = 1; month <= 12; month++) {
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    for (let day = 1; day <= daysInMonth; day++) {
      const probe = new Date(Date.UTC(year, month - 1, day, 9, 0, 0));
      const { ctx, campaigns } = getCampaignsForDate(probe);
      for (const c of campaigns) {
        events.push({ date: ctx.ymd, id: c.id, name: c.name, title: c.title });
      }
    }
  }
  return events;
}

/**
 * Execute due holiday campaigns once per campaign per year (idempotent via activitylog).
 */
export async function runHolidayCampaigns({ date = new Date(), dryRun = false } = {}) {
  const { ctx, campaigns } = getCampaignsForDate(date);
  if (campaigns.length === 0) {
    return { date: ctx.ymd, matched: 0, sent: [] };
  }

  const sent = [];
  for (const campaign of campaigns) {
    const campaignKey = `${campaign.id}:${ctx.year}`;

    const [existing] = await db.query(
      `SELECT id FROM activitylog WHERE action = 'Holiday Campaign' AND logName = 'Campaign' AND details LIKE ? LIMIT 1`,
      [`%"key":"${campaignKey}"%`]
    );

    if (existing.length > 0) {
      console.log(`🎉 [Campaign] Already sent ${campaignKey}, skipping.`);
      continue;
    }

    if (dryRun) {
      sent.push({ key: campaignKey, name: campaign.name, title: campaign.title, dryRun: true });
      continue;
    }

    console.log(`🎉 [Campaign] Blasting "${campaign.name}" (${campaignKey})...`);
    const result = await sendBroadcastToAll({
      title: campaign.title,
      greeting: campaign.greeting,
      message: campaign.message,
      type: campaign.type,
      sendEmail: true,
    });

    await db.query(
      `INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt)
       VALUES (?, 'SYSTEM', 'SYSTEM', 'Holiday Campaign', 'Campaign', ?, NOW())`,
      [
        ulid(),
        JSON.stringify({
          key: campaignKey,
          name: campaign.name,
          date: ctx.ymd,
          tenantsNotified: result.tenantsCount,
          emailsSent: result.emailsSent,
          emailsFailed: result.emailsFailed,
        }),
      ]
    );

    sent.push({ key: campaignKey, name: campaign.name, ...result });
  }

  return { date: ctx.ymd, matched: campaigns.length, sent };
}

const isLeapYear = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const toOrdinal = (n) => {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
};

export function buildAnniversaryCampaign({ businessName = 'your business', years = 1 } = {}) {
  const safeYears = Math.max(1, Number(years) || 1);
  const ordinal = toOrdinal(safeYears);
  const yrLabel = safeYears === 1 ? '1 year' : `${safeYears} years`;
  return {
    id: 'anniversary',
    name: `${ordinal} Provider Anniversary`,
    type: 'success',
    title: `🎂 Happy ${ordinal} Anniversary with hlynk, ${businessName || 'Partner'}!`,
    greeting: `Happy ${ordinal} Anniversary, {name}! 🥳🎂`,
    message:
      `Today marks ${yrLabel} since {business} joined the hlynk family — thank you for building and growing with us!\n\n` +
      `Here's to making your next year your strongest one yet:\n\n` +
      `• 📊 Check your Reports & Dashboard to celebrate how far {business} has come.\n` +
      `• 🔗 Keep sharing your public store & booking link so customers reach you 24/7.\n` +
      `• 💰 Invite fellow business owners from Subscription → Refer & Earn to unlock 50% 2nd-renewal bonuses.\n\n` +
      `Thank you for trusting hlynk to power your hustle — cheers to many more wins ahead! 🥂✨`,
  };
}

/**
 * Check every active provider's signup date (Africa/Nairobi) and send personalized
 * anniversary emails + in-app/push notifications once per year.
 */
export async function runAnniversaryCampaigns({ date = new Date(), dryRun = false } = {}) {
  const ctx = getEatDateParts(date);

  const [providers] = await db.query(`
    SELECT u.id as userId, u.tenantId, u.name, u.email, t.businessName,
           COALESCE(t.createdAt, u.createdAt) as joinedAt
    FROM user u
    JOIN tenant t ON u.tenantId = t.id
    WHERE u.role = 'PROVIDER'
      AND u.isActive = 1
      AND u.email IS NOT NULL
      AND u.email != ''
      AND COALESCE(t.createdAt, u.createdAt) IS NOT NULL
  `);

  const dueProviders = providers.filter((p) => {
    const joined = getEatDateParts(new Date(p.joinedAt));
    const years = ctx.year - joined.year;
    if (years < 1) return false;
    if (joined.md === ctx.md) return true;
    // Celebrate Feb 29 signups on Feb 28 in non-leap years
    return !isLeapYear(ctx.year) && joined.md === '02-29' && ctx.md === '02-28';
  });

  if (dueProviders.length === 0) {
    return { date: ctx.ymd, matched: 0, sent: [] };
  }

  const sent = [];
  const notifiedTenants = new Set();

  for (const p of dueProviders) {
    const joined = getEatDateParts(new Date(p.joinedAt));
    const years = ctx.year - joined.year;
    const key = `anniversary:${p.tenantId}:${ctx.year}`;

    const [existing] = await db.query(
      `SELECT id FROM activitylog WHERE action = 'Provider Anniversary' AND logName = 'Campaign' AND details LIKE ? LIMIT 1`,
      [`%"key":"${key}"%`]
    );

    if (existing.length > 0) {
      continue;
    }

    const content = buildAnniversaryCampaign({ businessName: p.businessName, years });

    if (dryRun) {
      sent.push({ key, email: p.email, businessName: p.businessName, years, dryRun: true });
      continue;
    }

    if (!notifiedTenants.has(p.tenantId)) {
      notifiedTenants.add(p.tenantId);
      const inAppMessage = content.message.replace(/\{business\}/gi, p.businessName || 'your business');
      await createNotification({
        tenantId: p.tenantId,
        title: content.title,
        message: inAppMessage,
        type: 'success',
        data: { url: '/dashboard/reports' },
      }).catch(() => {});
    }

    const emailRes = await sendBroadcastEmail({
      email: String(p.email).trim(),
      name: p.name,
      businessName: p.businessName,
      title: content.title,
      greeting: content.greeting,
      message: content.message,
      type: 'success',
      actionUrl: 'https://hlynk.co.ke/dashboard',
      actionText: 'Open hlynk',
    }).catch((err) => ({ success: false, error: err.message }));

    await db.query(
      `INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt)
       VALUES (?, ?, ?, 'Provider Anniversary', 'Campaign', ?, NOW())`,
      [
        ulid(),
        p.tenantId,
        p.userId,
        JSON.stringify({
          key,
          years,
          date: ctx.ymd,
          email: p.email,
          emailSent: !!emailRes?.success,
        }),
      ]
    );

    console.log(`🎂 [Anniversary] Sent ${years}-year anniversary to ${p.businessName} (${p.email})`);
    sent.push({ key, email: p.email, businessName: p.businessName, years, emailSent: !!emailRes?.success });
  }

  return { date: ctx.ymd, matched: dueProviders.length, sent };
}

export const startCampaignDaemon = () => {
  const runAll = async () => {
    await runHolidayCampaigns();
    await runAnniversaryCampaigns();
  };

  cron.schedule(
    '0 8 * * *',
    () => {
      runAll().catch((err) =>
        console.error('🔴 [Campaign Daemon Error]:', err.message)
      );
    },
    { timezone: 'Africa/Nairobi' }
  );

  setTimeout(() => {
    runAll().catch((err) =>
      console.error('🔴 [Campaign Startup Check Error]:', err.message)
    );
  }, 15_000);

  // console.log('📅 [Campaign Daemon] Scheduled daily holiday & provider anniversary campaigns (08:00 AM EAT)');
};
