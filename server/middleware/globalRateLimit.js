import rateLimit from 'express-rate-limit';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { autoBlockIP } from './ipBlocklist.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const paramsPath = path.join(__dirname, '../configs/params.json');

/**
 * Global Rate Limiter Middleware
 *
 * Applied server-wide (before all routes) to cap the total number of
 * requests any single IP can make regardless of endpoint.
 *
 * Defaults (overridable via params.json -> "rate_limit" block):
 *   windowMs : 60 000 ms  (1 minute window)
 *   max      : 120        (120 req/min per IP - generous for real users)
 *
 * NOTE: No custom keyGenerator — express-rate-limit v7+ handles IPv4/IPv6
 * correctly on its own when trust proxy is set (already set in index.js).
 */

function getParams() {
  try {
    return JSON.parse(fs.readFileSync(paramsPath, 'utf8'));
  } catch {
    return {};
  }
}

// ── 1. General global limiter ─────────────────────────────────────────────────

const params = getParams();
const rl = params.rate_limit || {};

const globalLimitHits = new Map(); // ip -> { count, resetAt }
const GLOBAL_STRIKE_WINDOW_MS = 5 * 60 * 1000;
const GLOBAL_STRIKE_THRESHOLD = 3;

export const globalRateLimiter = rateLimit({
  windowMs: rl.windowMs ?? 60 * 1000,   // 1-minute window
  max: rl.max ?? 120,                    // 120 requests per window per IP
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // Never rate-limit loopback, CORS preflight OPTIONS, or static media/storage asset reads
    const ip = req.clientIP || req.ip;
    if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return true;
    if (req.method === 'OPTIONS') return true;
    if (req.method === 'GET' || req.method === 'HEAD') {
      const p = req.path || '';
      if (
        p.startsWith('/api/v1/storage/') ||
        p.startsWith('/uploads/') ||
        p.startsWith('/assets/')
      ) {
        return true;
      }
    }
    return false;
  },
  handler: (req, res) => {
    const ip = req.clientIP || req.ip;
    console.warn(`[RATE-LIMIT] Global limit hit | IP: ${ip} | ${req.method} ${req.path}`);

    // Auto-block IPs that repeatedly hit the global rate limit (3+ times in 5 mins)
    const now = Date.now();
    const record = globalLimitHits.get(ip);
    if (!record || now > record.resetAt) {
      globalLimitHits.set(ip, { count: 1, resetAt: now + GLOBAL_STRIKE_WINDOW_MS });
    } else {
      record.count += 1;
      if (record.count >= GLOBAL_STRIKE_THRESHOLD) {
        globalLimitHits.delete(ip);
        autoBlockIP(ip, `repeated global rate-limit hits (${req.method} ${req.path})`);
      }
    }

    res.status(429).json({
      success: false,
      message: 'Too many requests. Please slow down.',
    });
  },
});

// ── 2. Scanner / probe trap ───────────────────────────────────────────────────
// Aggressively rate-limits IPs that repeatedly hit 404s (scanner pattern).
// Applied AFTER your routes but BEFORE the global 404 handler.

const scannerWindowMs = rl.scanner_windowMs ?? 60 * 1000; // 1 minute
const scannerMax = rl.scanner_max ?? 10;                   // 10 unknown-path hits/min

export const scannerTrapLimiter = rateLimit({
  windowMs: scannerWindowMs,
  max: scannerMax,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    const ip = req.clientIP || req.ip;
    return ip === '127.0.0.1' || ip === '::1';
  },
  handler: (req, res) => {
    const ip = req.clientIP || req.ip;
    console.warn(`[RATE-LIMIT] Scanner trap triggered | IP: ${ip} | ${req.method} ${req.path}`);
    autoBlockIP(ip, `scanner trap: ${req.method} ${req.path}`);
    res.status(429).json({
      success: false,
      message: 'Too many requests.',
    });
  },
});
