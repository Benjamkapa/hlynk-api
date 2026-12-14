import { db } from '../dbms/mysql.js';
import { redis } from '../utils/redis.js';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { ulid } from 'ulid';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createAdminNotification, sendPushToAdmins } from './notifications.js';
import { sendSecurityOtpEmail } from '../utils/email.js';
import { logSessionLogin, logSessionLogout, logSessionRefresh, logSessionAlert } from '../utils/sessionLogger.js';
import { isAdminIPAuthorized } from '../middleware/ipWhitelist.js';
import { validateKenyanPhone } from '../utils/phone.js';
import { sendWelcomeEmail } from '../utils/email.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const params = JSON.parse(fs.readFileSync(path.join(__dirname, '../configs/params.json'), 'utf8'));

const JWT_SECRET = params.jwt_secret || 'default_secret';
const REFRESH_SECRET = (params.refresh_secret || JWT_SECRET) + '_refresh';   // separate secret for refresh tokens
const JWT_EXPIRES_IN = params.jwt_expires_in || '7d';   // 7 days for stable, persisted sessions (was 15m)
const REFRESH_EXPIRES_IN = params.refresh_expires_in || '60d'; // 60 days

const IS_PROD = params.env !== 'LOCAL';
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const otpStore = new Map();

const maskEmail = (email = '') => {
  const [local, domain] = String(email).split('@');
  if (!local || !domain) return email;
  const visible = local.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(2, local.length - 2))}@${domain}`;
};

const hashOtp = (code) =>
  crypto.createHash('sha256').update(`${code}:${JWT_SECRET}`).digest('hex');

const createOtpChallenge = ({ userId, email, role, purpose, extra = {} }) => {
  if (otpStore.size > 2000) {
    const now = Date.now();
    for (const [k, v] of otpStore.entries()) {
      if (v.expiresAt <= now) otpStore.delete(k);
    }
  }
  const challengeId = crypto.randomBytes(24).toString('hex');
  const code = String(crypto.randomInt(100000, 1000000));
  otpStore.set(challengeId, {
    userId,
    email,
    role,
    purpose,
    extra,
    codeHash: hashOtp(code),
    attempts: 0,
    lastSentAt: Date.now(),
    expiresAt: Date.now() + OTP_TTL_MS,
  });
  return { challengeId, code };
};

const verifyOtpChallenge = ({ challengeId, code, purpose, userId = null }) => {
  const entry = otpStore.get(challengeId);
  if (!entry || entry.purpose !== purpose) {
    return { ok: false, status: 400, message: 'Verification session expired. Please request a new code.' };
  }
  if (userId && String(entry.userId) !== String(userId)) {
    return { ok: false, status: 403, message: 'Verification session does not match current user.' };
  }
  if (Date.now() > entry.expiresAt) {
    otpStore.delete(challengeId);
    return { ok: false, status: 400, message: 'Verification code expired. Please request a new one.' };
  }
  if (entry.attempts >= OTP_MAX_ATTEMPTS) {
    otpStore.delete(challengeId);
    return { ok: false, status: 429, message: 'Too many incorrect attempts. Please request a new code.' };
  }

  const submittedHash = hashOtp(String(code || '').trim());
  const a = Buffer.from(submittedHash, 'hex');
  const b = Buffer.from(entry.codeHash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    entry.attempts += 1;
    return {
      ok: false,
      status: 400,
      message: `Invalid verification code (${Math.max(0, OTP_MAX_ATTEMPTS - entry.attempts)} attempts left).`
    };
  }

  otpStore.delete(challengeId);
  return { ok: true, entry };
};

const slugify = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function uniqueSlug(base) {
  let slug = slugify(base);
  let [rows] = await db.query(`SELECT slug FROM tenant WHERE slug = ?`, [slug]);
  let exists = rows.length > 0;
  let i = 1;
  while (exists) {
    slug = `${slugify(base)}-${i++}`;
    [rows] = await db.query(`SELECT slug FROM tenant WHERE slug = ?`, [slug]);
    exists = rows.length > 0;
  }
  return slug;
}

/**
 * Set refresh token as an httpOnly cookie.
 * Supports cross-subdomain sharing (.hlynk.co.ke) in production.
 */
const setRefreshCookie = (res, token) => {
  const cookieOpts = {
    httpOnly: true,
    secure: IS_PROD,
    sameSite: IS_PROD ? 'none' : 'lax',
    path: '/',
    maxAge: 60 * 24 * 60 * 60 * 1000, // 60 days in ms
  };
  if (IS_PROD && !process.env.COOKIE_NO_DOMAIN) {
    cookieOpts.domain = '.hlynk.co.ke';
  }
  res.cookie('__hlynk_rt', token, cookieOpts);
};

const clearRefreshCookie = (res) => {
  const cookieOpts = {
    httpOnly: true,
    secure: IS_PROD,
    sameSite: IS_PROD ? 'none' : 'lax',
    path: '/',
  };
  if (IS_PROD && !process.env.COOKIE_NO_DOMAIN) {
    cookieOpts.domain = '.hlynk.co.ke';
  }
  res.clearCookie('__hlynk_rt', cookieOpts);
};

const issueTokens = async (user, res, userAgent = 'Unknown', ipAddress = 'Unknown') => {
  const sessionId = ulid();
  const payload = { userId: user.id, tenantId: user.tenantId, role: user.role, sessionId };
  
  const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
  const refreshToken = jwt.sign(payload, REFRESH_SECRET, { expiresIn: REFRESH_EXPIRES_IN });

  // Hash the token before storing it in the DB (so a DB leak doesn't compromise sessions)
  const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');

  await db.query(
    `INSERT INTO session (id, userId, token, userAgent, ipAddress, isActive, createdAt, lastActive) VALUES (?, ?, ?, ?, ?, 1, NOW(), NOW())`,
    [sessionId, user.id, tokenHash, userAgent, ipAddress]
  );

  // Set refresh token as httpOnly cookie
  setRefreshCookie(res, refreshToken);

  // Return access token, refresh token, and sessionId
  return { accessToken, refreshToken, sessionId };
};

export const googleAuth = async (req, res) => {
  const { credential, registration } = req.body;
  const ipAddress = req.ip;
  const userAgent = req.get('user-agent');

  try {
    const response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${credential}`);
    if (!response.ok) return res.status(400).json({ success: false, message: 'Invalid Google credential' });
    
    const payload = await response.json();
    const email = payload.email;

    const [userRows] = await db.query(`
      SELECT u.*, t.isActive as tenantIsActive, t.slug as tenantSlug, t.businessName, t.businessType, t.activeModules, t.referralCode,
             p.category, p.operationalSettings, p.photoUrl as providerPhotoUrl,
             s.planName, s.status, s.trialEndDate, s.endDate, s.customMonthlyPrice, s.billingNote
      FROM user u
      JOIN tenant t ON u.tenantId = t.id
      LEFT JOIN provider p ON p.tenantId = t.id
      LEFT JOIN subscription s ON s.tenantId = t.id
      WHERE u.email = ?
    `, [email]);

    let user = userRows[0];

    // SYNC PHOTO: Always update the photo from Google if it exists
    if (user && payload.picture && user.photoUrl !== payload.picture) {
      await db.query(`UPDATE user SET photoUrl = ?, updatedAt = NOW() WHERE id = ?`, [payload.picture, user.id]);
      user.photoUrl = payload.picture;
    }

    // HEAL REFERRAL CODE: Fix legacy accounts missing a code
    if (user && !user.referralCode) {
      const newRef = (user.businessName || 'HLNK').replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
      await db.query(`UPDATE tenant SET referralCode = ?, updatedAt = NOW() WHERE id = ?`, [newRef, user.tenantId]);
      user.referralCode = newRef;
    }

    // ENFORCE COMPLETE INFO FOR EXISTING PROVIDERS
    if (user && user.role === 'PROVIDER') {
      const phoneCheck = validateKenyanPhone(user.phone);
      if (!phoneCheck.isValid) {
        if (!registration) {
          return res.json({ 
            success: true,
            data: {
              action: 'REQUIRES_REGISTRATION', 
              googleDetails: { email, name: user.name || payload.name, picture: user.photoUrl || payload.picture, credential },
              existingDetails: {
                businessName: user.businessName || '',
                ownerName: user.name || payload.name || '',
                category: user.category || '',
                county: user.county || '',
                location: user.location || '',
                phone: ''
              },
              message: 'Please provide a valid and complete M-Pesa phone number to get started.'
            }
          });
        }

        // Provider submitted info to complete their profile
        const regPhoneCheck = validateKenyanPhone(registration.phone);
        if (!regPhoneCheck.isValid) {
          return res.status(400).json({ 
            success: false, 
            message: regPhoneCheck.error || 'A valid and complete 10-digit Kenyan phone number (07xx or 01xx) is required.' 
          });
        }

        const validName = (registration.ownerName || user.name || payload.name || '').trim();
        const validBusiness = (registration.businessName || user.businessName || '').trim();
        const validCounty = (registration.county || user.county || 'Nairobi').trim();
        const validLocation = (registration.location || user.location || '').trim();
        const validCategory = (registration.category || user.category || 'Other').trim();

        await db.query(`UPDATE user SET phone = ?, name = ?, updatedAt = NOW() WHERE id = ?`, [regPhoneCheck.normalized, validName, user.id]);
        await db.query(`UPDATE provider SET phone = ?, businessName = COALESCE(NULLIF(?, ''), businessName), category = COALESCE(NULLIF(?, ''), category), county = COALESCE(NULLIF(?, ''), county), location = COALESCE(NULLIF(?, ''), location), updatedAt = NOW() WHERE tenantId = ?`, [regPhoneCheck.normalized, validBusiness, validCategory, validCounty, validLocation, user.tenantId]);
        if (validBusiness) {
          await db.query(`UPDATE tenant SET businessName = ?, updatedAt = NOW() WHERE id = ?`, [validBusiness, user.tenantId]);
        }

        user.phone = regPhoneCheck.normalized;
        user.name = validName;
        user.businessName = validBusiness || user.businessName;
      }
    }

    if (!user) {
      if (!registration) {
        return res.json({ 
          success: true,
          data: {
            action: 'REQUIRES_REGISTRATION', 
            googleDetails: { email, name: payload.name, picture: payload.picture, credential } 
          }
        });
      }

      // Registration logic here - Enforce complete information
      const businessName = (registration.businessName || '').trim();
      const ownerName = (registration.ownerName || payload.name || '').trim();
      const county = (registration.county || '').trim();
      const location = (registration.location || '').trim();
      const category = (registration.category || '').trim();

      if (!businessName || businessName.length < 2) {
        return res.status(400).json({ 
          success: false, 
          message: 'Biashara / Business name is required (at least 2 characters).' 
        });
      }

      if (!ownerName) {
        return res.status(400).json({ 
          success: false, 
          message: 'Owner name is required.' 
        });
      }

      const phoneCheck = validateKenyanPhone(registration.phone);
      if (!phoneCheck.isValid) {
        return res.status(400).json({ 
          success: false, 
          message: phoneCheck.error || 'A valid and complete 10-digit Kenyan M-Pesa phone number (07xx or 01xx) is required to get started.' 
        });
      }

      if (!county) {
        return res.status(400).json({ 
          success: false, 
          message: 'County location is required.' 
        });
      }

      if (!location) {
        return res.status(400).json({ 
          success: false, 
          message: 'Town / specific area is required.' 
        });
      }

      if (!category) {
        return res.status(400).json({ 
          success: false, 
          message: 'Biashara category is required.' 
        });
      }

      const tenantId = ulid();
      const userId = ulid();
      const slug = await uniqueSlug(businessName);

      const connection = await db.getConnection();
      try {
        await connection.beginTransaction();

        // Default to PLUS (Starter - 4,450 KES) for new user trials
        const requestedPlan = 'PLUS';
        const subStatus = 2; // 2 = TRIAL
        
        let trialDays = 14; 
        let referredById = null;
        let referralApplied = false;

        if (registration.referralCode) {
          const cleanCode = registration.referralCode.trim().toUpperCase();
          const [refRows] = await connection.query(
            `SELECT u.id as ownerId, u.email as ownerEmail, u.phone as ownerPhone FROM tenant t JOIN user u ON u.tenantId = t.id WHERE t.referralCode = ? ORDER BY u.createdAt ASC LIMIT 1`, 
            [cleanCode]
          );
          if (refRows.length > 0) {
            const ref = refRows[0];
            const sameEmail = ref.ownerEmail && ref.ownerEmail.toLowerCase() === email.toLowerCase();
            const samePhone = ref.ownerPhone && ref.ownerPhone === phoneCheck.normalized;
            if (!sameEmail && !samePhone) {
              referredById = ref.ownerId;
              trialDays = 14;
              referralApplied = true;
            }
          }
        }

        const trialEndVal = `DATE_ADD(NOW(), INTERVAL ${trialDays} DAY)`;
        // JS equivalent for the response payload (so frontend FeatureGate sees an active trial)
        const trialEndDate = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000).toISOString();

        // Generate a new unique referral code for this tenant
        const newReferralCode = (businessName.replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase());

        await connection.query(`INSERT INTO tenant (id, slug, businessName, referralCode, referredById, isActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 1, NOW(), NOW())`, [tenantId, slug, businessName, newReferralCode, referredById]);
        await connection.query(`INSERT INTO user (id, tenantId, name, phone, email, role, photoUrl, eulaAcceptedAt, passwordHash, isActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 'PROVIDER', ?, NOW(), 'GOOGLE_AUTH', 1, NOW(), NOW())`, [userId, tenantId, ownerName, phoneCheck.normalized, email, payload.picture || null]);
        await connection.query(`INSERT INTO provider (id, tenantId, userId, businessName, phone, category, county, location, isActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW())`, [ulid(), tenantId, userId, businessName, phoneCheck.normalized, category, county, location]);
        await connection.query(`INSERT INTO subscription (id, tenantId, planName, status, trialEndDate, createdAt, updatedAt) VALUES (?, ?, ?, ?, ${trialEndVal}, NOW(), NOW())`, [ulid(), tenantId, requestedPlan, subStatus]);
        
        
        await connection.commit();

        // 🎉 Send welcome email to the new provider (fire-and-forget – never blocks signup)
        sendWelcomeEmail({ email, name: ownerName, businessName }).catch((e) =>
          console.error('⚠️  Welcome email failed (new provider):', e?.message || e)
        );

        // 3. Notify Admins (Native Push + In-App)
        await createAdminNotification({
          title: 'New Vendor Registration',
          message: `${registration.businessName} has just joined the platform.`,
          type: 'system'
        });

        const [newUser] = await db.query(`SELECT * FROM user WHERE id = ?`, [userId]);
        const { accessToken, refreshToken, sessionId } = await issueTokens(newUser[0], res, userAgent, ipAddress);
        
        // Real-Time Session Audit
        logSessionLogin({
          user: newUser[0],
          tenant: { id: tenantId, businessName: registration.businessName },
          ipAddress,
          userAgent,
          sessionId,
          isNew: true
        });

        return res.json({ 
          success: true, 
          data: { 
            accessToken, 
            refreshToken, 
            referralApplied,
            user: { ...newUser[0], activeModules: ['POS'], subscription: { planName: requestedPlan, status: subStatus, trialEndDate } } 
          } 
        });
      } catch (err) {
        if (connection) await connection.rollback();
        throw err;
      } finally {
        if (connection) connection.release();
      }
    }

    if (user.isActive === 0 || !user.tenantIsActive) return res.status(403).json({ success: false, message: 'Account inactive, contact admin for assistance.' });

    // ADMIN CONCURRENT SESSION HANDLING
    // IP Whitelist blocking is disabled to support roaming/dynamic networks.
    // Existing sessions are NOT killed automatically. Instead, existing admins
    // are notified with details of the new incoming session so they can kill it or leave it be.
    const resolvedIP = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || ipAddress || 'Unknown';

    if (user.role === 'SUPER_ADMIN') {
      if (!user.email) {
        return res.status(400).json({ success: false, message: 'Admin account has no email configured for OTP verification.' });
      }
      const { challengeId, code } = createOtpChallenge({
        userId: user.id,
        email: user.email,
        role: user.role,
        purpose: 'admin_login',
        extra: { resolvedIP, userAgent: userAgent || 'Unknown' }
      });

      const emailRes = await sendSecurityOtpEmail({
        email: user.email,
        name: user.name,
        code,
        purpose: 'admin_login',
        expiresMinutes: 10
      });

      if (!emailRes?.success) {
        otpStore.delete(challengeId);
        return res.status(500).json({ success: false, message: 'Failed to send admin verification OTP email. Please check email settings.' });
      }

      return res.json({
        success: true,
        data: {
          action: 'REQUIRES_ADMIN_OTP',
          otpToken: challengeId,
          maskedEmail: maskEmail(user.email),
          message: `Admin verification code sent to ${maskEmail(user.email)}`
        }
      });
    }

    let activeModules = [];
    try {
      activeModules = typeof user.activeModules === 'string' ? JSON.parse(user.activeModules) : (user.activeModules || []);
    } catch (_) { activeModules = []; }
    if (!Array.isArray(activeModules) || activeModules.length === 0) {
      activeModules = ['POS'];
    }

    const { accessToken, refreshToken, sessionId } = await issueTokens(user, res, userAgent, resolvedIP);
    
    // Real-Time Session Audit
    logSessionLogin({
      user,
      tenant: { id: user.tenantId, businessName: user.businessName },
      ipAddress: resolvedIP,
      userAgent,
      sessionId,
      isNew: false
    });

    let logoUrl = null;
    if (user.operationalSettings) {
      try {
        const ops = typeof user.operationalSettings === 'string' ? JSON.parse(user.operationalSettings) : user.operationalSettings;
        logoUrl = ops?.logoUrl || null;
      } catch (_) {}
    }
    if (!logoUrl && user.providerPhotoUrl) {
      logoUrl = user.providerPhotoUrl;
    }

    return res.json({ 
      success: true, 
      data: { 
        accessToken, 
        refreshToken,         // still in body for backwards-compat during transition
        user: {
          ...user,
          logoUrl,
          activeModules,
          subscription: {
            planName: user.planName,
            status: user.status,
            trialEndDate: user.trialEndDate,
            endDate: user.endDate,
            customMonthlyPrice: user.customMonthlyPrice != null ? Number(user.customMonthlyPrice) : null,
            billingNote: user.billingNote || null
          },
          permissions: typeof user.permissions === 'string' ? JSON.parse(user.permissions) : user.permissions || []
        } 
      } 
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const logout = async (req, res) => {
  const { sessionId } = req.user;
  try {
    await db.query(`UPDATE session SET isActive = 0 WHERE id = ?`, [sessionId]);
    clearRefreshCookie(res);
    logSessionLogout({ user: req.user, sessionId, ipAddress: req.ip });
    return res.json({ success: true, data: { message: 'Logged out' } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Logout failed' });
  }
};

export const me = async (req, res) => {
  const { userId } = req.user;
  try {
    const [rows] = await db.query(`
      SELECT 
        u.id, u.name, u.phone, u.email, u.role, u.photoUrl, u.permissions,
        t.id as tenantId, t.slug as tenantSlug, t.businessName, t.businessType, t.activeModules, t.referralCode,
        p.category, p.operationalSettings, p.photoUrl as providerPhotoUrl,
        s.planName, s.status, s.trialEndDate, s.endDate, s.customMonthlyPrice, s.billingNote,
        (SELECT COUNT(*) FROM payment WHERE tenantId = t.id AND isRented = 1 LIMIT 1) as isRented
      FROM user u
      JOIN tenant t ON u.tenantId = t.id
      LEFT JOIN provider p ON p.tenantId = t.id
      LEFT JOIN subscription s ON s.tenantId = t.id
      WHERE u.id = ?
    `, [userId]);

    if (!rows || rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const user = rows[0];

    // HEAL REFERRAL CODE
    if (!user.referralCode) {
      const newRef = (user.businessName || 'HLNK').replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
      await db.query(`UPDATE tenant SET referralCode = ?, updatedAt = NOW() WHERE id = ?`, [newRef, user.tenantId]);
      user.referralCode = newRef;
    }

    // SYNC PHOTO IF MISSING: If the DB has no photo but we can get it from Google, sync it
    if (!user.photoUrl && req.user?.picture) {
       await db.query(`UPDATE user SET photoUrl = ?, updatedAt = NOW() WHERE id = ?`, [req.user.picture, userId]);
       user.photoUrl = req.user.picture;
    }

    let activeModules = [];
    try {
      activeModules = typeof user.activeModules === 'string' ? JSON.parse(user.activeModules) : (user.activeModules || []);
    } catch (_) { activeModules = []; }

    if (!Array.isArray(activeModules) || activeModules.length === 0) {
      activeModules = ['POS'];
    }

    let logoUrl = null;
    if (user.operationalSettings) {
      try {
        const ops = typeof user.operationalSettings === 'string' ? JSON.parse(user.operationalSettings) : user.operationalSettings;
        logoUrl = ops?.logoUrl || null;
      } catch (_) {}
    }
    if (!logoUrl && user.providerPhotoUrl) {
      logoUrl = user.providerPhotoUrl;
    }

    return res.json({
      success: true,
      data: {
        ...user,
        logoUrl,
        activeModules,
        subscription: {
          planName: user.planName,
          status: user.status,
          trialEndDate: user.trialEndDate,
          endDate: user.endDate,
          customMonthlyPrice: user.customMonthlyPrice != null ? Number(user.customMonthlyPrice) : null,
          billingNote: user.billingNote || null
        },
        permissions: typeof user.permissions === 'string' ? JSON.parse(user.permissions) : user.permissions || []
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const refresh = async (req, res) => {
  // Support both: httpOnly cookie (preferred) and body fallback (localStorage persistence)
  const refreshToken = req.cookies?.__hlynk_rt || req.body?.refreshToken;
  
  if (!refreshToken) {
    return res.status(401).json({ success: false, message: 'No refresh token provided' });
  }
  
  try {
    const decoded = jwt.verify(refreshToken, REFRESH_SECRET);
    const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    
    // Look up active session
    const [sessions] = await db.query(
      `SELECT * FROM session WHERE id = ? AND isActive = 1`, 
      [decoded.sessionId]
    );

    if (sessions.length === 0) {
      return res.status(401).json({ success: false, message: 'Session expired or invalidated' });
    }

    const session = sessions[0];

    // Concurrency grace period: if concurrent requests refresh at the exact same second,
    // allow the request if the session was refreshed within the last 60 seconds.
    if (session.token !== tokenHash) {
      const lastActiveDiff = session.lastActive ? (Date.now() - new Date(session.lastActive).getTime()) / 1000 : 999;
      if (lastActiveDiff > 60) {
        await db.query(`UPDATE session SET isActive = 0 WHERE id = ?`, [decoded.sessionId]);
        clearRefreshCookie(res);
        return res.status(401).json({ success: false, message: 'Session invalidated. Please log in again.' });
      }
    }

    // Verify user + tenant are still active before issuing new tokens
    const [userCheck] = await db.query(
      `SELECT u.isActive as userActive, t.isActive as tenantActive 
       FROM user u JOIN tenant t ON u.tenantId = t.id 
       WHERE u.id = ?`, 
      [decoded.userId]
    );
    
    if (!userCheck.length || !userCheck[0].userActive || !userCheck[0].tenantActive) {
      await db.query(`UPDATE session SET isActive = 0 WHERE id = ?`, [decoded.sessionId]);
      clearRefreshCookie(res);
      return res.status(403).json({ success: false, message: 'Account deactivated' });
    }

    // ROTATION: Issue new access token (7d) and refresh token (60d)
    const newAccessToken = jwt.sign(
      { userId: decoded.userId, tenantId: decoded.tenantId, role: decoded.role, sessionId: decoded.sessionId }, 
      JWT_SECRET, 
      { expiresIn: JWT_EXPIRES_IN }
    );
    const newRefreshToken = jwt.sign(
      { userId: decoded.userId, tenantId: decoded.tenantId, role: decoded.role, sessionId: decoded.sessionId }, 
      REFRESH_SECRET, 
      { expiresIn: REFRESH_EXPIRES_IN }
    );
    
    const newTokenHash = crypto.createHash('sha256').update(newRefreshToken).digest('hex');
    await db.query(`UPDATE session SET token = ?, lastActive = NOW() WHERE id = ?`, [newTokenHash, decoded.sessionId]);

    // Set new refresh token cookie
    setRefreshCookie(res, newRefreshToken);

    logSessionRefresh({ user: decoded, sessionId: decoded.sessionId, ipAddress: req.ip });

    return res.json({ 
      success: true, 
      data: { 
        accessToken: newAccessToken, 
        refreshToken: newRefreshToken 
      } 
    });
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid refresh token' });
  }
};

export const verifyAdminOtp = async (req, res) => {
  const { otpToken, otp } = req.body || {};
  const check = verifyOtpChallenge({ challengeId: otpToken, code: otp, purpose: 'admin_login' });
  if (!check.ok) {
    return res.status(check.status).json({ success: false, message: check.message });
  }

  try {
    const { entry } = check;
    const [userRows] = await db.query(`
      SELECT u.*, t.isActive as tenantIsActive, t.slug as tenantSlug, t.businessName, t.businessType, t.activeModules, t.referralCode,
             p.category, p.operationalSettings, p.photoUrl as providerPhotoUrl,
             s.planName, s.status, s.trialEndDate, s.endDate, s.customMonthlyPrice, s.billingNote
      FROM user u
      JOIN tenant t ON u.tenantId = t.id
      LEFT JOIN provider p ON p.tenantId = t.id
      LEFT JOIN subscription s ON s.tenantId = t.id
      WHERE u.id = ?
      LIMIT 1
    `, [entry.userId]);

    const user = userRows?.[0];
    if (!user || user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'Admin account not found.' });
    }
    if (user.isActive === 0 || !user.tenantIsActive) {
      return res.status(403).json({ success: false, message: 'Account inactive, contact admin for assistance.' });
    }

    const resolvedIP = entry.extra?.resolvedIP || req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || req.ip || 'Unknown';
    const userAgent = entry.extra?.userAgent || req.get('user-agent') || 'Unknown';

    const [priorAdminSessions] = await db.query(
      `SELECT id FROM session WHERE userId = ? AND isActive = 1`,
      [user.id]
    );

    const { accessToken, refreshToken, sessionId } = await issueTokens(user, res, userAgent, resolvedIP);

    logSessionLogin({
      user,
      tenant: { id: user.tenantId, businessName: user.businessName },
      ipAddress: resolvedIP,
      userAgent,
      sessionId,
      isNew: false
    });

    if (priorAdminSessions && priorAdminSessions.length > 0) {
      try {
        const { parseDevice } = await import('../utils/sessionLogger.js');
        const device = parseDevice(userAgent);
        await sendPushToAdmins({
          title: '⚠️ New Admin Session Active',
          body: `A new admin login for ${user.email} from IP ${resolvedIP} (${device.summary}) was initiated. Your existing session is still active. Review or terminate this new session if unrecognized.`,
          type: 'security',
          data: { url: '/admin/user-operations', sessionId, ip: resolvedIP }
        });
      } catch (err) {
        console.error('[SECURITY] Failed to dispatch concurrent session alert:', err.message);
      }
    }

    let activeModules = [];
    try {
      activeModules = typeof user.activeModules === 'string' ? JSON.parse(user.activeModules) : (user.activeModules || []);
    } catch (_) { activeModules = []; }
    if (!Array.isArray(activeModules) || activeModules.length === 0) activeModules = ['POS'];

    let logoUrl = null;
    if (user.operationalSettings) {
      try {
        const ops = typeof user.operationalSettings === 'string' ? JSON.parse(user.operationalSettings) : user.operationalSettings;
        logoUrl = ops?.logoUrl || null;
      } catch (_) {}
    }
    if (!logoUrl && user.providerPhotoUrl) logoUrl = user.providerPhotoUrl;

    return res.json({
      success: true,
      data: {
        accessToken,
        refreshToken,
        user: {
          ...user,
          logoUrl,
          activeModules,
          subscription: {
            planName: user.planName,
            status: user.status,
            trialEndDate: user.trialEndDate,
            endDate: user.endDate,
            customMonthlyPrice: user.customMonthlyPrice != null ? Number(user.customMonthlyPrice) : null,
            billingNote: user.billingNote || null
          },
          permissions: typeof user.permissions === 'string' ? JSON.parse(user.permissions) : user.permissions || []
        }
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const resendAdminOtp = async (req, res) => {
  const { otpToken } = req.body || {};
  const existing = otpStore.get(otpToken);
  if (!existing || existing.purpose !== 'admin_login' || Date.now() > existing.expiresAt) {
    return res.status(400).json({ success: false, message: 'Verification session expired. Please sign in with Google again.' });
  }
  if (Date.now() - existing.lastSentAt < 25_000) {
    return res.status(429).json({ success: false, message: 'Please wait a few seconds before requesting another code.' });
  }

  const newCode = String(crypto.randomInt(100000, 1000000));
  existing.codeHash = hashOtp(newCode);
  existing.attempts = 0;
  existing.lastSentAt = Date.now();
  existing.expiresAt = Date.now() + OTP_TTL_MS;

  const emailRes = await sendSecurityOtpEmail({
    email: existing.email,
    name: 'Admin',
    code: newCode,
    purpose: 'admin_login',
    expiresMinutes: 10
  });

  if (!emailRes?.success) {
    return res.status(500).json({ success: false, message: 'Failed to resend verification email.' });
  }

  return res.json({
    success: true,
    data: { maskedEmail: maskEmail(existing.email), message: `New code sent to ${maskEmail(existing.email)}` }
  });
};

export const sendSettingsOtp = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id, name, email, role FROM user WHERE id = ? LIMIT 1`,
      [req.user.userId]
    );
    const user = rows?.[0];
    if (!user) {
      return res.status(404).json({ success: false, message: 'User account not found.' });
    }
    if (!user.email) {
      return res.status(400).json({ success: false, message: 'No email address is associated with this account.' });
    }

    const { challengeId, code } = createOtpChallenge({
      userId: user.id,
      email: user.email,
      role: user.role,
      purpose: 'provider_settings'
    });

    const emailRes = await sendSecurityOtpEmail({
      email: user.email,
      name: user.name,
      code,
      purpose: 'provider_settings',
      expiresMinutes: 10
    });

    if (!emailRes?.success) {
      otpStore.delete(challengeId);
      return res.status(500).json({ success: false, message: 'Failed to send verification code to your email.' });
    }

    return res.json({
      success: true,
      data: {
        otpToken: challengeId,
        maskedEmail: maskEmail(user.email),
        expiresInSeconds: 600,
        message: `Verification code sent to ${maskEmail(user.email)}`
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const verifySettingsOtp = async (req, res) => {
  const { otpToken, otp } = req.body || {};
  const check = verifyOtpChallenge({
    challengeId: otpToken,
    code: otp,
    purpose: 'provider_settings',
    userId: req.user.userId
  });
  if (!check.ok) {
    return res.status(check.status).json({ success: false, message: check.message });
  }

  return res.json({
    success: true,
    data: {
      verified: true,
      unlockExpiresAt: Date.now() + 15 * 60 * 1000
    }
  });
};
