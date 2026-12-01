import { db } from '../dbms/mysql.js';
import { sendEmail } from './email.js';

const COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes per unique error key
const ADMIN_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

const _lastSentAt = new Map();
let _cachedAdminEmails = [];
let _adminCacheExpiry = 0;

const esc = (val = '') =>
  String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

async function getAdminAlertRecipients() {
  const now = Date.now();
  if (_cachedAdminEmails.length > 0 && now < _adminCacheExpiry) {
    return _cachedAdminEmails;
  }

  const emails = new Set();
  if (process.env.ADMIN_ALERT_EMAIL) {
    process.env.ADMIN_ALERT_EMAIL.split(',')
      .map((e) => e.trim())
      .filter(Boolean)
      .forEach((e) => emails.add(e));
  }

  try {
    const [admins] = await db.query(
      "SELECT email FROM user WHERE role = 'SUPER_ADMIN' AND email IS NOT NULL AND email != ''"
    );
    for (const row of admins) {
      if (row.email) emails.add(row.email.trim());
    }
  } catch (err) {
    console.error('[ALERT-MONITOR] Failed to load SUPER_ADMIN emails:', err.message);
  }

  _cachedAdminEmails = [...emails];
  _adminCacheExpiry = now + ADMIN_CACHE_TTL_MS;
  return _cachedAdminEmails;
}

function pruneCooldownMap(now) {
  if (_lastSentAt.size < 200) return;
  for (const [k, ts] of _lastSentAt.entries()) {
    if (now - ts > COOLDOWN_MS) _lastSentAt.delete(k);
  }
}

/**
 * Asynchronously notify all SUPER_ADMIN emails when a 5xx error or runtime crash occurs.
 * Rate-limited to 1 alert per unique route/source every 15 minutes so it never floods SMTP.
 */
export function notifyAdminsOfError({
  source = 'Server Error',
  method = '',
  path = '',
  statusCode = 500,
  message = 'Unknown error',
  stack = '',
  ip = '',
  userEmail = '',
}) {
  const now = Date.now();
  const key = `${source}:${method}:${path}:${statusCode}`;
  const last = _lastSentAt.get(key);
  if (last && now - last < COOLDOWN_MS) return;

  _lastSentAt.set(key, now);
  pruneCooldownMap(now);

  // Fire-and-forget on next tick so we never block the HTTP response
  setImmediate(async () => {
    try {
      const recipients = await getAdminAlertRecipients();
      if (recipients.length === 0) return;

      const routeLabel = method && path ? `${method} ${path}` : source;
      const subject = `[hlynk Alert] ${statusCode ? `${statusCode} ` : ''}${routeLabel}`;
      const timeStr = new Date().toLocaleString('en-GB', { hour12: false });
      const stackSnippet = stack ? String(stack).split('\n').slice(0, 8).join('\n') : '';

      const html = `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:620px;margin:0 auto;padding:20px;background:#f8fafc;color:#0f172a;">
          <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:20px;">
            <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#dc2626;text-transform:uppercase;letter-spacing:0.05em;">hlynk Server Alert</p>
            <h2 style="margin:0 0 14px;font-size:18px;color:#0f172a;">${esc(source)}${statusCode ? ` (${esc(statusCode)})` : ''}</h2>
            <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:14px;">
              <tr><td style="padding:6px 0;color:#64748b;width:110px;">Time</td><td style="padding:6px 0;font-weight:600;">${esc(timeStr)}</td></tr>
              ${routeLabel ? `<tr><td style="padding:6px 0;color:#64748b;">Endpoint</td><td style="padding:6px 0;font-family:monospace;">${esc(routeLabel)}</td></tr>` : ''}
              ${ip ? `<tr><td style="padding:6px 0;color:#64748b;">Client IP</td><td style="padding:6px 0;font-family:monospace;">${esc(ip)}</td></tr>` : ''}
              ${userEmail ? `<tr><td style="padding:6px 0;color:#64748b;">User</td><td style="padding:6px 0;">${esc(userEmail)}</td></tr>` : ''}
              <tr><td style="padding:6px 0;color:#64748b;">Error</td><td style="padding:6px 0;color:#b91c1c;font-weight:600;">${esc(message)}</td></tr>
            </table>
            ${
              stackSnippet
                ? `<pre style="margin:0;padding:12px;background:#0f172a;color:#e2e8f0;border-radius:6px;font-size:11px;overflow-x:auto;white-space:pre-wrap;">${esc(stackSnippet)}</pre>`
                : ''
            }
            <p style="margin:14px 0 0;font-size:11px;color:#64748b;">Cooldown: identical alerts for this endpoint are suppressed for 15 minutes.</p>
          </div>
        </div>
      `;

      await sendEmail({
        to: recipients.join(', '),
        subject,
        html,
      });
    } catch (err) {
      console.error('[ALERT-MONITOR] Failed to send admin alert email:', err.message);
    }
  });
}
