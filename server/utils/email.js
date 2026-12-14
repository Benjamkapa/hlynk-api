import nodemailer from 'nodemailer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '../.env'), quiet: true });

// Read params.json if available
let params = {};
try {
  const paramsPath = path.join(__dirname, '../configs/params.json');
  if (fs.existsSync(paramsPath)) {
    params = JSON.parse(fs.readFileSync(paramsPath, 'utf8'));
  }
} catch (e) {}

let transporter = null;

export const getTransporter = () => {
  if (transporter) return transporter;

  const SMTP_HOST = process.env.BREVO_SMTP_HOST || process.env.SMTP_HOST || params.smtp_host || 'smtp-relay.brevo.com';
  const SMTP_PORT = parseInt(process.env.BREVO_SMTP_PORT || process.env.SMTP_PORT || params.smtp_port || '587', 10);
  const SMTP_USER = process.env.BREVO_SMTP_USER || process.env.SMTP_USER || params.smtp_user;
  const SMTP_PASS = process.env.BREVO_SMTP_KEY || process.env.SMTP_PASS || params.smtp_pass || params.brevo_api_key;

  if (!SMTP_USER || !SMTP_PASS) {
    return null;
  }

  transporter = nodemailer.createTransport({
    pool: true,
    maxConnections: 5,
    maxMessages: Infinity,
    rateDelta: 1000,
    rateLimit: 15,
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465, // true for 465, false for 587
    auth: {
      user: SMTP_USER,
      pass: SMTP_PASS,
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
    tls: {
      rejectUnauthorized: process.env.NODE_ENV === 'production',
    },
  });

  return transporter;
};

/* ───────────────────────── Design tokens ───────────────────────── */

const LOGO_URL = 'https://ik.imagekit.io/jyhkrwjfg/logo.png';
const LOGO_WIDTH = 96; // displayed width in px. Upload the PNG at 2x (192px wide) so it stays sharp on phones.

const C = {
  bg: '#EEF1EF', // page background (soft grey-green)
  deep: '#0F2A22', // headings
  emerald: '#0B6B50', // links and buttons
  line: '#E6ECE8', // hairlines
  tint: '#F3F8F5', // note block background
  ink: '#2B3A34', // body text
  muted: '#5F706A',
  footer: '#14352B', // dark footer block
  footerText: '#9FBFB1',
};
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Helvetica, Arial, sans-serif";

/* ───────────────────────── Small helpers ───────────────────────── */

// User-supplied values (names, titles, messages) must never inject HTML into an email.
const esc = (value = '') =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const toText = (html) =>
  html
    .replace(/<div style="display:none[\s\S]*?<\/div>/i, '')
    .replace(/<(style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h\d|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const BADGE_TONES = {
  warning: '#92400E',
  urgent: '#991B1B',
};

// Only warnings and urgent notices get a small label. Friendly emails stay clean.
const badge = (tone, text) =>
  BADGE_TONES[tone]
    ? `<p style="margin:0 0 6px 0; font-family:${SANS}; font-size:13px; line-height:18px; font-weight:600; color:${BADGE_TONES[tone]};">${text}</p>`
    : '';

// Simple divided list
const steps = (items) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:16px 0 8px 0;">${items
    .map(
      (item, i) => `<tr><td style="padding:11px 0; border-top:1px solid ${C.line};${i === items.length - 1 ? ` border-bottom:1px solid ${C.line};` : ''} font-family:${SANS}; font-size:14px; line-height:21px; color:${C.muted};"><strong style="color:${C.ink};">${item.title}</strong><br>${item.text}</td></tr>`,
    )
    .join('')}</table>`;

// Soft note block
const box = (innerHtml) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0;"><tr><td bgcolor="${C.tint}" style="background-color:${C.tint}; padding:14px 16px; font-family:${SANS}; font-size:14px; line-height:22px; color:${C.muted};">${innerHtml}</td></tr></table>`;

/**
 * Common base wrapper for hlynk branded emails.
 * Same signature as before: { title, bodyHtml, ctaText, ctaUrl, footerNote }
 */
const renderEmailLayout = ({ title, preheader = '', bodyHtml, ctaText, ctaUrl, footerNote }) => {
  const currentYear = new Date().getFullYear();
  const preheaderHtml = preheader
    ? `<div style="display:none; max-height:0; overflow:hidden; opacity:0; mso-hide:all; font-size:1px; line-height:1px; color:${C.bg};">${esc(preheader)}</div>`
    : '';
  return `
<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="x-apple-disable-message-reformatting">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <title>${esc(title)}</title>
  <style>
    body { margin:0; padding:0; width:100% !important; -webkit-text-size-adjust:100%; }
    table { border-collapse:collapse; }
    img { border:0; outline:none; text-decoration:none; -ms-interpolation-mode:bicubic; }
    a { color:${C.emerald}; }
    .content p { margin:0 0 14px 0; }
    @media only screen and (max-width:560px) {
      .container { width:100% !important; }
      .outer { padding:0 !important; }
      .px { padding-left:24px !important; padding-right:24px !important; }
    }
  </style>
</head>
<body style="margin:0; padding:0; background-color:${C.bg};">
  ${preheaderHtml}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.bg}">
    <tr>
      <td class="outer" align="center" style="padding:32px 12px;">
        <table role="presentation" class="container" width="520" cellpadding="0" cellspacing="0" border="0" style="width:520px; max-width:520px;">

          <!-- White body -->
          <tr>
            <td bgcolor="#FFFFFF" style="background-color:#FFFFFF;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">

                <!-- Logo -->
                <tr>
                  <td class="px" align="left" style="padding:36px 40px 0 40px;">
                    <img src="${LOGO_URL}" alt="hlynk" width="${LOGO_WIDTH}" style="display:block; width:${LOGO_WIDTH}px; max-width:${LOGO_WIDTH}px; height:auto; border:0; font-family:${SANS}; font-size:20px; font-weight:700; color:${C.emerald};">
                  </td>
                </tr>

                <!-- Content -->
                <tr>
                  <td class="px content" style="padding:32px 40px 0 40px; font-family:${SANS}; font-size:14px; line-height:22px; color:${C.ink};">
                    ${bodyHtml}
                    ${
                      ctaText && ctaUrl
                        ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 4px 0;">
                      <tr>
                        <td align="center" bgcolor="${C.emerald}" style="background-color:${C.emerald}; border-radius:4px;">
                          <a href="${ctaUrl}" target="_blank" style="display:inline-block; padding:12px 26px; font-family:${SANS}; font-size:14px; line-height:20px; font-weight:600; color:#FFFFFF !important; text-decoration:none;">${ctaText}</a>
                        </td>
                      </tr>
                    </table>`
                        : ''
                    }
                  </td>
                </tr>

                <!-- Sign-off -->
                <tr>
                  <td class="px" style="padding:22px 40px 40px 40px; font-family:${SANS}; font-size:14px; line-height:22px; color:${C.ink};">
                    — The hlynk Team
                  </td>
                </tr>

              </table>
            </td>
          </tr>

          <!-- Dark footer block -->
          <tr>
            <td class="px" align="center" bgcolor="${C.footer}" style="background-color:${C.footer}; padding:28px 40px 30px 40px;">
              <p style="margin:0 0 20px 0; font-family:${SANS}; font-size:12px; line-height:18px; font-weight:600; color:#FFFFFF;">
                <a href="https://hlynk.co.ke/dashboard" style="color:#FFFFFF; text-decoration:none;">Manage Your Account</a>
                &nbsp;|&nbsp;
                <a href="mailto:info@hlynk.co.ke" style="color:#FFFFFF; text-decoration:none;">Customer Support</a>
                &nbsp;|&nbsp;
                <a href="https://hlynk.co.ke" style="color:#FFFFFF; text-decoration:none;">hlynk.co.ke</a>
              </p>
              <p style="margin:0 0 10px 0; font-family:${SANS}; font-size:11px; line-height:17px; color:${C.footerText}; text-align:left;">
                You are receiving this email because you have an account on hlynk. Need support? Email us at
                <a href="mailto:info@hlynk.co.ke" style="color:#CDE6DB;">info@hlynk.co.ke</a> or call <a href="tel:+254750954980">0750954980</a>.
              </p>
              <p style="margin:0; font-family:${SANS}; font-size:11px; line-height:17px; color:${C.footerText}; text-align:left;">
                &copy; ${currentYear} hlynk. All rights reserved.
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();
};

/**
 * Core generic send function
 */
export const sendEmail = async ({ to, subject, html, text }) => {
  try {
    const client = getTransporter();

    if (!client) {
      console.warn(`[Email] Brevo / SMTP credentials not configured. Skipping email to "${to}" (Subject: "${subject}")`);
      return { success: false, reason: 'SMTP_NOT_CONFIGURED' };
    }

    const fromName = process.env.EMAIL_FROM_NAME || 'hlynk';
    const fromEmail = process.env.EMAIL_FROM_ADDRESS || process.env.EMAIL_FROM || params.email_from || 'info@hlynk.co.ke';

    const mailOptions = {
      from: `"${fromName}" <${fromEmail}>`,
      to,
      subject,
      text: text || toText(html), // plain text fallback
      html,
    };

    try {
      const info = await client.sendMail(mailOptions);
      console.log(`✉️ [Email] Sent successfully to ${to}`);
      return { success: true, messageId: info.messageId };
    } catch (firstErr) {
      // Retry once after a brief pause for transient SMTP connection/rate-limit drops
      await new Promise((r) => setTimeout(r, 800));
      const info = await client.sendMail(mailOptions);
      console.log(`✉️ [Email] Sent successfully to ${to} (on retry)`);
      return { success: true, messageId: info.messageId };
    }
  } catch (error) {
    const details = [error.code, error.responseCode, error.response || error.message].filter(Boolean).join(' | ');
    console.error(`🔴 [Email] Failed sending email to ${to}: ${details}`);
    return { success: false, error: details };
  }
};

/**
 * 1. Welcome Email for Newly Signed In / Registered Users
 */
export const sendWelcomeEmail = async ({ email, name, businessName }) => {
  const greeting = name ? `Hey ${esc(name)},` : 'Hello,';
  const bizTitle = businessName ? ` for <strong>${esc(businessName)}</strong>` : '';

  const bodyHtml = `
    ${badge('success', 'Welcome aboard')}
    <p>${greeting}</p>
    <p>Thank you for joining us${bizTitle}. Here is where we suggest you begin:</p>
    ${steps([
      { title: 'Add your products', text: 'Set up your stock in <strong>Inventory</strong>.' },
      { title: 'Record your first sale', text: 'Use the <strong>POS</strong> to sell and issue receipts.' },
      { title: 'Share your business link', text: 'Let customers find you in one tap.' },
    ])}
    <p style="margin-top:14px;">Your <strong>14-day free trial</strong> is active. No card needed.</p>
  `;

  const html = renderEmailLayout({
    title: 'Welcome to hlynk',
    bodyHtml,
    ctaText: 'Open my dashboard',
    ctaUrl: 'https://hlynk.co.ke/dashboard',
    footerNote: 'If you ever need onboarding help, our support team is ready on WhatsApp and email.',
  });

  return sendEmail({
    to: email,
    subject: `Welcome to hlynk, ${businessName || name || 'Partner'}`,
    html,
  });
};

/**
 * 2. Subscription Expiry Reminder (e.g. 3 Days Remaining)
 */
export const sendSubscriptionReminderEmail = async ({ email, name, businessName, daysRemaining = 3, planName = 'Business Pro', expiryDate }) => {
  const greeting = name ? `Hey ${esc(name)},` : 'Hello,';
  const dateStr = expiryDate ? new Date(expiryDate).toLocaleDateString('en-KE', { dateStyle: 'medium' }) : 'soon';

  const bodyHtml = `
    ${badge('warning', `Expires in ${daysRemaining} day${daysRemaining !== 1 ? 's' : ''}`)}
    <p>${greeting}</p>
    <p>This is a quick reminder that your <strong>${esc(planName)}</strong> plan for <strong>${esc(businessName || 'your business')}</strong> is scheduled to expire on <strong>${dateStr}</strong> (${daysRemaining} day${daysRemaining !== 1 ? 's' : ''} left).</p>
    <p>To avoid any disruption to your sales, barcode scanning, M-Pesa reconciliation and receipts, please renew before the expiry date.</p>
    ${box(`
      <strong style="color:${C.deep};">Plan details</strong><br>
      Business: ${esc(businessName || 'N/A')}<br>
      Tier: ${esc(planName)}<br>
      Renew easily with an M-Pesa STK push on your phone.
    `)}
  `;

  const html = renderEmailLayout({
    title: 'Subscription Expiry Reminder',
    bodyHtml,
    ctaText: 'Renew subscription',
    ctaUrl: 'https://hlynk.co.ke/dashboard/subscription',
    footerNote: 'Renewing early extends seamlessly from your current expiry date without losing any active days.',
  });

  return sendEmail({
    to: email,
    subject: `Reminder: Your hlynk subscription expires in ${daysRemaining} days (${businessName || 'Action Required'})`,
    html,
  });
};

/**
 * 3. Subscription Expired & 3-Day Post-Expiry Grace Reminder
 */
export const sendSubscriptionExpiredEmail = async ({ email, name, businessName, daysExpired = 0, planName = 'Business Pro' }) => {
  const greeting = name ? `Hey ${esc(name)},` : 'Hello,';
  const isGracePeriod = daysExpired > 0;

  const badgeTone = isGracePeriod ? 'urgent' : 'warning';
  const badgeText = isGracePeriod ? `Expired ${daysExpired} day${daysExpired !== 1 ? 's' : ''} ago` : 'Plan expired today';

  const bodyHtml = `
    ${badge(badgeTone, badgeText)}
    <p>${greeting}</p>
    <p>The subscription for <strong>${esc(businessName || 'your business')}</strong> (${esc(planName)}) ${isGracePeriod ? `expired ${daysExpired} day${daysExpired !== 1 ? 's' : ''} ago` : 'has expired today'}.</p>
    <p>Your business records, inventory and past sales receipts are securely saved. Active selling and multi-device access are paused until you renew.</p>
    ${steps([
      { title: 'Open your billing page', text: 'Use the button below.' },
      { title: 'Enter your M-Pesa number', text: 'The one you would like to pay with.' },
      { title: 'Approve the prompt on your phone', text: 'Your access is restored immediately.' },
    ])}
  `;

  const html = renderEmailLayout({
    title: 'hlynk Subscription Notice',
    bodyHtml,
    ctaText: 'Renew and restore access',
    ctaUrl: 'https://hlynk.co.ke/dashboard/subscription',
    footerNote: 'Need flexible arrangements or help with payment? Contact our support desk at info@hlynk.co.ke.',
  });

  return sendEmail({
    to: email,
    subject: isGracePeriod
      ? `Action Required: Your hlynk service expired ${daysExpired} days ago (${businessName || 'your account'})`
      : `Your hlynk subscription expired today (${businessName || 'your account'})`,
    html,
  });
};

const toFirstName = (name = '') => {
  const first = String(name || '').trim().split(/\s+/)[0];
  if (!first) return '';
  return first.charAt(0).toUpperCase() + first.slice(1);
};

const interpolateTokens = (text = '', { firstName = '', businessName = '' } = {}) =>
  String(text || '')
    .replace(/\{name\}/gi, firstName || 'Partner')
    .replace(/\{business\}/gi, businessName || 'your business');

const formatBroadcastMessageHtml = (message = '', tokens = {}) => {
  const resolved = interpolateTokens(message, tokens);
  const blocks = resolved.split(/\n\n+/);
  return blocks
    .map((block) => {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      const isBulletBlock = lines.length > 0 && lines.every((l) => l.startsWith('•') || l.startsWith('- '));
      if (isBulletBlock) {
        const itemsHtml = lines
          .map((l) => {
            const clean = l.replace(/^[•-]\s*/, '');
            return `<tr><td style="padding:5px 0; font-family:${SANS}; font-size:14px; line-height:21px; color:${C.ink};">&#10024; ${esc(clean)}</td></tr>`;
          })
          .join('');
        return box(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${itemsHtml}</table>`);
      }
      return `<p>${lines.map((l) => esc(l)).join('<br/>')}</p>`;
    })
    .join('');
};

/**
 * 4. Super Admin Broadcast & Promotional Messages
 */
export const sendBroadcastEmail = async ({ email, name, businessName, title = '', greeting = undefined, message, type = 'info', actionUrl = 'https://hlynk.co.ke/dashboard', actionText = 'Open hlynk' }) => {
  const firstName = toFirstName(name);
  const tokens = { firstName, businessName };
  let resolvedGreeting = '';
  if (typeof greeting === 'function') {
    resolvedGreeting = greeting(firstName, businessName);
  } else if (typeof greeting === 'string') {
    resolvedGreeting = interpolateTokens(greeting, tokens);
  } else if (greeting === undefined) {
    resolvedGreeting = firstName ? `Hey ${firstName},` : 'Hello Partner,';
  }

  const badgeTone = type === 'warning' ? 'warning' : 'success';
  const cleanTitle = title && String(title).trim() ? interpolateTokens(String(title).trim(), tokens) : '';
  const emailSubject = cleanTitle || 'A quick note from hlynk';
  const formattedMsgHtml = formatBroadcastMessageHtml(message, tokens);

  const bodyHtml = `
    ${badge(badgeTone, 'Announcement')}
    ${resolvedGreeting ? `<p style="font-size:16px; font-weight:700; color:${C.deep}; margin:0 0 14px 0;">${esc(resolvedGreeting)}</p>` : ''}
    ${formattedMsgHtml}
  `;

  const html = renderEmailLayout({
    title: emailSubject,
    bodyHtml,
    ctaText: actionText,
    ctaUrl: actionUrl,
    footerNote: 'You received this official announcement as an active business partner on the hlynk platform.',
  });

  return sendEmail({
    to: email,
    subject: emailSubject,
    html,
  });
};

/**
 * 5. Account Removed / Deleted Farewell Email
 */
export const sendAccountDeletedEmail = async ({ email, name, businessName, deletedBy = 'self' }) => {
  const greeting = name ? `Hey ${esc(name)},` : 'Hello,';
  const bizText = businessName ? ` for <strong>${esc(businessName)}</strong>` : '';
  const reasonText =
    deletedBy === 'admin'
      ? `Your hlynk account${bizText} has been removed by a platform administrator.`
      : deletedBy === 'owner'
        ? `Your staff access${bizText} on hlynk has been removed by your business administrator.`
        : `Your hlynk account${bizText} and its associated records have been permanently deleted as requested.`;

  const bodyHtml = `
    ${badge('warning', 'Account removed')}
    <p>${greeting}</p>
    <p>${reasonText}</p>
    <p>Thank you for spending time with hlynk. If this was done in error, or if you ever decide to return and set up a fresh workspace, our team is always happy to help.</p>
  `;

  const html = renderEmailLayout({
    title: 'Account Removed — hlynk',
    bodyHtml,
    ctaText: 'Contact support',
    ctaUrl: 'mailto:info@hlynk.co.ke',
    footerNote: 'If you did not expect this change, please reach out to info@hlynk.co.ke immediately.',
  });

  return sendEmail({
    to: email,
    subject: `Your hlynk account${businessName ? ` (${businessName})` : ''} has been removed`,
    html,
  });
};

/**
 * 6. Polite 3-Day Inactivity Reminder
 */
export const sendInactivityReminderEmail = async ({ email, name, businessName, daysInactive = 3 }) => {
  const greeting = name ? `Hey ${esc(name)},` : 'Hey there,';
  const bizName = businessName ? esc(businessName) : 'your business';

  const bodyHtml = `
    ${badge('success', 'We miss you')}
    <p>${greeting}</p>
    <p>It has been <strong>${daysInactive} days</strong> since we last saw activity on <strong>${bizName}</strong>.</p>
    <p>Your inventory, sales tools and M-Pesa tracking are right where you left them, ready whenever you are.</p>
    ${steps([
      { title: 'Check today’s stock', text: 'Keep tabs on fast-moving items in seconds.' },
      { title: 'Record a quick sale', text: 'Issue clean digital receipts in one tap.' },
    ])}
  `;

  const html = renderEmailLayout({
    title: 'Quick check-in from hlynk',
    bodyHtml,
    ctaText: 'Jump back into hlynk',
    ctaUrl: 'https://hlynk.co.ke/dashboard',
    footerNote: 'Need a hand getting set up or importing your products? Just reply to this email.',
  });

  return sendEmail({
    to: email,
    subject: `${businessName ? `${businessName} — ` : ''}Your hlynk workspace is waiting for you`,
    html,
  });
};

export const sendSaleReceiptEmail = async ({
  email,
  recipientName,
  businessName = 'hlynk Store',
  logoUrl = null,
  sale,
  isProviderCopy = false,
}) => {
  if (!email || !sale) return { skipped: true, reason: 'Missing email or sale' };

  const safeBiz = esc(businessName || 'hlynk Store');
  const receiptNo = esc(String(sale.id || '').slice(-8).toUpperCase() || 'RECEIPT');
  const items = Array.isArray(sale.items) ? sale.items : [];
  const totalAmount = Number(sale.totalAmount || 0);
  const netAmount = totalAmount / 1.16;
  const vatAmount = totalAmount - netAmount;
  const createdStr = new Date(sale.createdAt || Date.now()).toLocaleString('en-KE', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const itemRowsHtml = items
    .map((item) => {
      const qty = Number(item.quantity || 1);
      const price = Number(item.price || 0);
      const lineTotal = qty * price;
      return `
        <tr>
          <td style="padding:8px 0;border-bottom:1px dashed #e2e8f0;color:#0f172a;font-size:13px;">${esc(item.name || 'Item')}</td>
          <td style="padding:8px 6px;border-bottom:1px dashed #e2e8f0;text-align:center;color:#475569;font-size:13px;">${qty}</td>
          <td style="padding:8px 6px;border-bottom:1px dashed #e2e8f0;text-align:right;color:#475569;font-size:13px;">KES ${price.toLocaleString()}</td>
          <td style="padding:8px 0;border-bottom:1px dashed #e2e8f0;text-align:right;font-weight:700;color:#0f172a;font-size:13px;">KES ${lineTotal.toLocaleString()}</td>
        </tr>
      `;
    })
    .join('');

  const logoBlock = logoUrl
    ? `<div style="text-align:center;margin-bottom:12px;"><img src="${esc(logoUrl)}" alt="${safeBiz}" style="max-height:56px;max-width:160px;object-fit:contain;border-radius:10px;" /></div>`
    : '';

  const bodyHtml = `
    ${logoBlock}
    ${badge(isProviderCopy ? 'info' : 'success', isProviderCopy ? 'Sale Receipt Copy' : 'Official Receipt')}
    <p>Hi ${esc(recipientName || (isProviderCopy ? businessName : 'Customer'))},</p>
    <p>${
      isProviderCopy
        ? `A sale of <strong>KES ${totalAmount.toLocaleString()}</strong> was just recorded at <strong>${safeBiz}</strong>.`
        : `Thank you for your purchase from <strong>${safeBiz}</strong>. Here is your official receipt.`
    }</p>
    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;padding:16px;margin:16px 0;">
      <table width="100%" cellspacing="0" cellpadding="0" style="margin-bottom:10px;font-size:12px;color:#475569;">
        <tr>
          <td><strong>Receipt:</strong> #${receiptNo}</td>
          <td align="right"><strong>Date:</strong> ${esc(createdStr)}</td>
        </tr>
        <tr>
          <td style="padding-top:4px;"><strong>Customer:</strong> ${esc(sale.customerName || 'Walk-in')}</td>
          <td align="right" style="padding-top:4px;"><strong>Method:</strong> ${esc(sale.paymentMethod || 'CASH')}</td>
        </tr>
      </table>
      <table width="100%" cellspacing="0" cellpadding="0" style="border-top:1px solid #cbd5e1;margin-top:8px;">
        <thead>
          <tr>
            <th align="left" style="padding:8px 0;font-size:11px;color:#64748b;text-transform:uppercase;">Item</th>
            <th align="center" style="padding:8px 6px;font-size:11px;color:#64748b;text-transform:uppercase;">Qty</th>
            <th align="right" style="padding:8px 6px;font-size:11px;color:#64748b;text-transform:uppercase;">Price</th>
            <th align="right" style="padding:8px 0;font-size:11px;color:#64748b;text-transform:uppercase;">Total</th>
          </tr>
        </thead>
        <tbody>
          ${itemRowsHtml}
        </tbody>
      </table>
      <table width="100%" cellspacing="0" cellpadding="0" style="margin-top:12px;font-size:12px;color:#475569;">
        <tr>
          <td>Net Total</td>
          <td align="right">KES ${netAmount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
        </tr>
        <tr>
          <td style="padding-top:4px;">16.0% VAT</td>
          <td align="right" style="padding-top:4px;">KES ${vatAmount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
        </tr>
        <tr>
          <td style="padding-top:10px;border-top:2px solid #0f172a;font-size:15px;font-weight:800;color:#0f172a;">Total Paid</td>
          <td align="right" style="padding-top:10px;border-top:2px solid #0f172a;font-size:15px;font-weight:800;color:#0D4A3E;">KES ${totalAmount.toLocaleString()}</td>
        </tr>
      </table>
    </div>
  `;

  const html = renderEmailLayout({
    title: `${businessName} — Receipt #${receiptNo}`,
    bodyHtml,
    ctaText: isProviderCopy ? 'View Sales History' : undefined,
    ctaUrl: isProviderCopy ? 'https://hlynk.co.ke/dashboard/sales-history' : undefined,
    footerNote: `Issued by ${businessName} via hlynk.`,
  });

  return sendEmail({
    to: email,
    subject: `${isProviderCopy ? '[Sale Copy] ' : ''}Receipt #${receiptNo} from ${businessName} (KES ${totalAmount.toLocaleString()})`,
    html,
  });
};

export const sendSecurityOtpEmail = async ({
  email,
  name,
  code,
  purpose = 'admin_login',
  expiresMinutes = 10,
}) => {
  const isAdminLogin = purpose === 'admin_login';
  const title = isAdminLogin
    ? 'Admin Portal Verification Code'
    : 'Account & Payment Settings Verification';
  const greeting = name ? `Hi ${esc(name)},` : 'Hello,';
  const contextLine = isAdminLogin
    ? 'Use the 6-digit verification code below to complete your sign-in to the <strong>hlynk Admin Portal</strong>.'
    : 'Use the 6-digit verification code below to unlock <strong>Account &amp; Profile</strong> and <strong>Payment Gateway</strong> settings on your hlynk account.';

  const bodyHtml = `
    ${badge('warning', 'Security Verification')}
    <p>${greeting}</p>
    <p>${contextLine}</p>
    <div style="margin:20px 0;padding:18px;border-radius:14px;background:#f8fafc;border:1px dashed #94a3b8;text-align:center;">
      <div style="font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:#64748b;margin-bottom:8px;">
        One-Time Passcode
      </div>
      <div style="font-family:'Courier New',monospace;font-size:30px;font-weight:800;letter-spacing:0.28em;color:#0D4A3E;">
        ${esc(code)}
      </div>
      <div style="margin-top:8px;font-size:12px;color:#64748b;">
        Expires in ${expiresMinutes} minutes
      </div>
    </div>
    <p style="font-size:12px;color:#64748b;">
      If you did not request this code, please ignore this email and review your active sessions.
    </p>
  `;

  const html = renderEmailLayout({
    title,
    bodyHtml,
    footerNote: 'Never share this verification code with anyone. hlynk support will never ask for it.',
  });

  return sendEmail({
    to: email,
    subject: `${code} is your hlynk ${isAdminLogin ? 'Admin Login' : 'Settings'} verification code`,
    html,
  });
};

export default {
  sendEmail,
  sendWelcomeEmail,
  sendSubscriptionReminderEmail,
  sendSubscriptionExpiredEmail,
  sendBroadcastEmail,
  sendAccountDeletedEmail,
  sendInactivityReminderEmail,
  sendSaleReceiptEmail,
  sendSecurityOtpEmail,
  getTransporter,
};