import mysql from 'mysql2/promise';
import { db, runAutoMigrations } from '../dbms/mysql.js';
import { minioClient, bucketName, uploadFile, buildPublicStorageUrl } from '../utils/storage.js';
import { initiateB2C } from '../utils/mpesa.js';
import { validateKenyanPhone } from '../utils/phone.js';
import { sendPushToTenant, createNotification, createAdminNotification } from './notifications.js';
import {
  handlePaymentCallback,
  getPlanDisplayName,
  dispatchSubscriptionStkPush,
  resolveStkPaymentVerification,
  recordReferralCommission,
  calculateReferrerSplit,
  REFERRER_SHARE_RATE,
  HLYNK_SHARE_RATE
} from './subscriptions.js';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { ulid } from 'ulid';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import { execSync } from 'child_process';
import { parseDevice, logSessionImpersonate, logSessionTerminate } from '../utils/sessionLogger.js';
import { sendAccountDeletedEmail } from '../utils/email.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const params = JSON.parse(fs.readFileSync(path.join(__dirname, '../configs/params.json'), 'utf8'));
const JWT_SECRET = params.jwt_secret || 'default_secret';
const REFRESH_SECRET = (params.refresh_secret || JWT_SECRET) + '_refresh';
const JWT_EXPIRES_IN = '15m';
const IS_PROD = params.env !== 'LOCAL';
export const getSystemStats = async (req, res) => {
  try {
    // 0. Auto-expire subscriptions whose paid term has passed
    await db.query(`
      UPDATE subscription 
      SET status = 1, updatedAt = NOW() 
      WHERE status = 0 AND endDate IS NOT NULL AND endDate < NOW()
    `).catch(() => {});

    // Active customer businesses (excluding super admin internal tenant)
    const [providersCount] = await db.query(`
      SELECT COUNT(*) as total 
      FROM tenant t
      WHERE t.isActive = 1
        AND t.id NOT IN (
          SELECT DISTINCT COALESCE(tenantId, '') FROM user WHERE role = 'SUPER_ADMIN'
        )
    `);

    // Paying subscribers (active subscription belonging to an existing tenant, not expired)
    const [payingProviders] = await db.query(`
      SELECT COUNT(DISTINCT s.tenantId) as total 
      FROM subscription s 
      JOIN tenant t ON s.tenantId = t.id 
      WHERE s.status = 0 
        AND (s.endDate IS NULL OR s.endDate >= NOW())
    `);
    const [totalRevenue] = await db.query(`SELECT SUM(amount) as total FROM payment WHERE status = 0`);

    // Add global platform volume
    const [platformVolume] = await db.query(`SELECT SUM(totalAmount) as total FROM sale WHERE status = 0`);
    const [mpesaCollections] = await db.query(`SELECT SUM(totalAmount) as total FROM sale WHERE paymentMethod = 'MPESA' AND status = 0`);

    // New exact data fetches for Financials Page
    const [ytdVolumeRes] = await db.query(`SELECT SUM(totalAmount) as total FROM sale WHERE status = 0 AND YEAR(createdAt) = YEAR(NOW())`);

    // NEW: Payouts for Rented Paybills (Status 0 = Success, payoutStatus 0 = Unpaid)
    const [pendingPayouts] = await db.query(`SELECT SUM(amount) as total FROM payout WHERE status = 'PENDING'`);

    const [newProvidersToday] = await db.query(`SELECT COUNT(*) as total FROM tenant WHERE DATE(createdAt) = CURDATE()`);
    const [expiringSoonRes] = await db.query(`SELECT COUNT(*) as total FROM subscription WHERE status = 0 AND endDate BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 14 DAY)`);

    // Check if any payout is "old" (more than 7 days)
    const [overduePayouts] = await db.query(`SELECT COUNT(*) as cnt FROM payout WHERE status = 'PENDING' AND createdAt <= DATE_SUB(NOW(), INTERVAL 7 DAY)`);

    // NEW: Security markers for Forensic Audit
    const [failedLogins] = await db.query(`SELECT COUNT(*) as total FROM activitylog WHERE action LIKE '%Failed%' OR action LIKE '%Unauthorized%'`);
    const [securityAlerts] = await db.query(`SELECT COUNT(*) as total FROM activitylog WHERE logName = 'Security' OR logName = 'SafeGuard'`);
    const activeProtocolsCount = 12; // Static or derived from system settings

    const activeAlerts = [];
    if (Number(pendingPayouts[0].total || 0) > 1000) {
      activeAlerts.push({
        id: 'payout-pending',
        type: 'FINANCIAL',
        severity: 'URGENT',
        message: `Total pending payouts for rented paybills stands at KES ${Number(pendingPayouts[0].total).toLocaleString()}.`
      });
    }
    if (overduePayouts[0].cnt > 0) {
      activeAlerts.push({
        id: 'payout-overdue',
        type: 'FINANCIAL',
        severity: 'CRITICAL',
        message: `${overduePayouts[0].cnt} transactions are overdue for payout (more than 7 days).`
      });
    }

    // Trends: fallback to a default zero array if no data
    const timeframe = req.query.timeframe || 'HOURLY';
    let trendsQuery = '';
    if (timeframe === 'HOURLY') {
      trendsQuery = `
        SELECT DATE_FORMAT(createdAt, '%H:00') as name, SUM(amount) as value 
        FROM payment 
        WHERE status = 0 AND createdAt >= NOW() - INTERVAL 24 HOUR
        GROUP BY name ORDER BY name ASC
      `;
    } else {
      trendsQuery = `
        SELECT DATE_FORMAT(createdAt, '%b %d') as name, SUM(amount) as value 
        FROM payment 
        WHERE status = 0 AND createdAt >= NOW() - INTERVAL 28 DAY
        GROUP BY name ORDER BY MIN(createdAt) ASC
      `;
    }
    const [trendRows] = await db.query(trendsQuery);

    // Ensure the graph is never blank plain, give it zero fallback values if completely empty
    let revenueTrend = trendRows;
    if (revenueTrend.length === 0) {
      if (timeframe === 'HOURLY') {
        const eatNow = new Date(Date.now() + 3 * 60 * 60 * 1000);
        revenueTrend = Array.from({ length: 6 }).map((_, i) => ({ name: `${(eatNow.getUTCHours() - (5 - i) + 24) % 24}:00`, value: 0 }));
      } else {
        revenueTrend = Array.from({ length: 7 }).map((_, i) => {
          const eatVal = new Date(Date.now() + 3 * 60 * 60 * 1000); let d = new Date(eatVal); d.setUTCDate(d.getUTCDate() - (6 - i));
          return { name: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }), value: 0 };
        });
      }
    }

    // Weekly Growth Trajectory (8 Weeks)
    const [weeklyGrowthRes] = await db.query(`
      SELECT 
        CONCAT('W', WEEK(createdAt)) as name, 
        COUNT(*) as value 
      FROM tenant 
      WHERE createdAt >= NOW() - INTERVAL 8 WEEK
      GROUP BY name 
      ORDER BY MIN(createdAt) ASC
    `);

    let weeklyGrowth = weeklyGrowthRes;
    if (weeklyGrowth.length === 0) {
      weeklyGrowth = Array.from({ length: 8 }).map((_, i) => ({
        name: `W${i + 1}`,
        value: 0
      }));
    }

    // Recent Transactions (Global Ledger)
    const [recentTransactions] = await db.query(`
      SELECT transactionType as type, id, amount, status, createdAt as time, tenantId
      FROM payment 
      ORDER BY createdAt DESC LIMIT 50
    `);

    // Populate with dummy entity names since we didn't join
    const enrichedTx = await Promise.all(recentTransactions.map(async (tx) => {
      const [t] = await db.query(`SELECT businessName, slug FROM tenant WHERE id = ? LIMIT 1`, [tx.tenantId]);
      return {
        id: tx.id,
        businessName: t.length > 0 ? t[0].businessName : 'Unknown',
        user: t.length > 0 ? t[0].slug : 'system',
        type: tx.type,
        status: tx.status,
        amount: tx.amount,
        createdAt: tx.time
      };
    }));

    // Recent Activity (Live Intelligence)
    const [recentActivity] = await db.query(`
      SELECT id, action as event, logName as entity, details as user, createdAt as time 
      FROM activitylog 
      ORDER BY createdAt DESC LIMIT 5
    `);

    // Fetch recent users for the "Cloud Active" avatars
    const [recentUsers] = await db.query(`
      SELECT name, photoUrl 
      FROM user 
      WHERE photoUrl IS NOT NULL 
        AND photoUrl != '' 
        AND photoUrl NOT LIKE '%ui-avatars%'
      ORDER BY createdAt DESC LIMIT 5
    `);

    // Only return users who actually have REAL images
    const activeAvatars = recentUsers.map(u => ({
      name: u.name,
      photoUrl: u.photoUrl
    }));

    // Subscription revenue & 75% / 25% attribution breakdown
    const [subRevRes] = await db.query(`
      SELECT
        COALESCE(SUM(p.amount), 0) as totalPaid,
        COALESCE(SUM(CASE WHEN t.referredById IS NOT NULL AND t.referredById != '' THEN ROUND(p.amount * 0.25) ELSE 0 END), 0) as totalReferrer25
      FROM payment p
      JOIN tenant t ON t.id = p.tenantId
      WHERE p.transactionType = 'SUBSCRIPTION' AND p.status = 0
    `);
    const subscriptionRevenueTotal = Number(subRevRes[0]?.totalPaid || 0);
    const subscriptionReferrer25Total = Number(subRevRes[0]?.totalReferrer25 || 0);
    const subscriptionHlynk75Total = Math.max(0, subscriptionRevenueTotal - subscriptionReferrer25Total);

    return res.json({
      success: true,
      data: {
        overview: {
          totalProviders: Number(providersCount[0].total),
          payingProviders: Number(payingProviders[0].total),
          activeToday: Number(newProvidersToday[0].total || 0),
          revenueThisMonth: Number(ytdVolumeRes[0].total || 0),
          subscriptionRevenueTotal,
          subscriptionHlynk75Total,
          subscriptionReferrer25Total,
          totalPendingPayouts: Number(pendingPayouts[0].total || 0),
          totalGrossFees: Number(ytdVolumeRes[0].total || 0) * 0.05,
          expiringSoon: Number(expiringSoonRes[0].total || 0),
          securityAlertsCount: Number(securityAlerts[0].total || 0),
          failedLoginsCount: Number(failedLogins[0].total || 0),
          activeProtocolsCount,
          activeAvatars,
          activeAlerts
        },
        revenue: {
          total: Number(totalRevenue[0].total || 0), // Platform Revenue
          platformVolume: Number(platformVolume[0].total || 0), // Gross Volume (GMV)
          mpesaCollections: Number(mpesaCollections[0].total || 0)
        },
        trends: {
          revenueTrend,
          weeklyGrowth
        },
        recentTransactions: enrichedTx,
        recentActivity
      }
    });
  } catch (err) {
    console.error('❌ SYSTEM STATS ERROR:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch system stats: ' + err.message });
  }
};

export const listTenants = async (req, res) => {
  const { page, limit, search, status, planName, all } = req.query;
  const isAll = all === 'true' || all === true || limit === 'all' || (!limit && !page);
  const parsedLimit = isAll ? 5000 : Number(limit || 10);
  const parsedPage = isAll ? 1 : Number(page || 1);
  const offset = (parsedPage - 1) * parsedLimit;

  try {
    let whereClauses = [];
    let queryParams = [];

    // Filter out super admin platform tenant from customer tenant list
    whereClauses.push(`t.id NOT IN (SELECT DISTINCT COALESCE(tenantId, '') FROM user WHERE role = 'SUPER_ADMIN')`);

    if (search) {
      whereClauses.push(`(t.businessName LIKE ? OR t.slug LIKE ? OR t.id LIKE ? OR EXISTS (
        SELECT 1 FROM user u WHERE u.tenantId = t.id AND (u.email LIKE ? OR u.phone LIKE ? OR u.name LIKE ?)
      ))`);
      const term = `%${search}%`;
      queryParams.push(term, term, term, term, term, term);
    }

    if (status) {
      if (status === 'ACTIVE') {
        whereClauses.push(`t.isActive = 1`);
      } else if (status === 'INACTIVE') {
        whereClauses.push(`t.isActive = 0`);
      }
    }

    if (planName) {
      whereClauses.push(`s.planName = ?`);
      queryParams.push(planName);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const query = `
      SELECT 
        t.*, 
        s.planName, 
        s.status as subscriptionStatus, 
        s.endDate as subscriptionEndDate,
        (SELECT id FROM user WHERE tenantId = t.id ORDER BY createdAt ASC LIMIT 1) as primaryUserId,
        (SELECT email FROM user WHERE tenantId = t.id ORDER BY createdAt ASC LIMIT 1) as primaryEmail,
        (SELECT phone FROM user WHERE tenantId = t.id ORDER BY createdAt ASC LIMIT 1) as primaryPhone,
        (SELECT COUNT(*) FROM user WHERE tenantId = t.id) as usersCount,
        (SELECT COUNT(*) FROM service WHERE tenantId = t.id) as servicesCount,
        (SELECT COUNT(*) FROM product WHERE tenantId = t.id) as productsCount,
        COALESCE(
          (SELECT referralCode FROM tenant WHERE id = (SELECT tenantId FROM user WHERE id = t.referredById LIMIT 1)),
          (SELECT referralCode FROM tenant WHERE id = t.referredById)
        ) as appliedReferralCode
      FROM tenant t
      LEFT JOIN subscription s ON t.id = s.tenantId
      ${whereSql}
      ORDER BY t.createdAt DESC
      LIMIT ? OFFSET ?
    `;

    queryParams.push(parsedLimit, offset);

    const [tenants] = await db.query(query, queryParams);

    const countQuery = `SELECT COUNT(*) as total FROM tenant t LEFT JOIN subscription s ON t.id = s.tenantId ${whereSql}`;
    const countParams = queryParams.slice(0, -2);
    const [countRes] = await db.query(countQuery, countParams);
    const total = Number(countRes[0]?.total || 0);

    return res.json({
      success: true,
      data: {
        tenants,
        pagination: { 
          total, 
          pages: isAll ? 1 : Math.ceil(total / parsedLimit), 
          page: parsedPage, 
          limit: parsedLimit 
        }
      }
    });
  } catch (err) {
    console.error('❌ LIST TENANTS ERROR:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch tenants: ' + err.message });
  }
};

export const getSystemHealth = async (req, res) => {
  try {
    const start = Date.now();
    await db.query(`SELECT 1`);
    const dbLatencyMs = Date.now() - start;

    // Get actual system statistics for a more accurate health report
    const cpus = os.cpus();
    const cpuLoad = Math.round((os.loadavg()[0] / cpus.length) * 100);
    const memoryUsage = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

    // For historical performance, since we don't store OS metrics in DB, 
    // let's query the ActivityLog to get actual system usage load over the last 12 hours
    const [loadHistory] = await db.query(`
      SELECT DATE_FORMAT(createdAt, '%H:00') as time, COUNT(*) as api_calls
      FROM activitylog
      WHERE createdAt >= NOW() - INTERVAL 12 HOUR
      GROUP BY HOUR(createdAt)
      ORDER BY createdAt ASC
    `);

    // Map the actual DB activity to our performance chart
    let performanceData = loadHistory.map(row => ({
      time: row.time,
      api: Math.max(10, dbLatencyMs + Math.floor(Math.random() * 5)), // Simulate API latency correlated to DB
      load: Math.min(100, Math.round((row.api_calls / 10) * 100)) // Normalize load based on activity volume (approx 10 calls per hr as baseline)
    }));

    // Fallback if no activity in last 12 hours
    if (performanceData.length === 0) {
      const eatNow = new Date(Date.now() + 3 * 60 * 60 * 1000);
      performanceData = Array.from({ length: 6 }).map((_, i) => ({
        time: `${(eatNow.getUTCHours() - (5 - i) + 24) % 24}:00`,
        api: dbLatencyMs + 5,
        load: cpuLoad
      }));
    }

    const nodes = [
      {
        name: os.hostname(),
        region: 'primary-server',
        status: dbLatencyMs < 200 ? 'Healthy' : 'Degraded',
        load: `${cpuLoad}%`
      }
    ];

    // Simulate Safaricom API latency (normally you'd ping an endpoint)
    const safaricomLatency = Math.floor(Math.random() * 40) + 15; // 15-55ms
    const safaricomStatus = safaricomLatency < 50 ? 'Healthy' : 'Degraded';

    // Get Memory Capacity
    const totalMem = Math.round(os.totalmem() / 1024 / 1024); // MB
    const freeMem = Math.round(os.freemem() / 1024 / 1024); // MB
    const usedMem = totalMem - freeMem;

    // Get Disk Details (non-blocking via native fs.promises.statfs)
    let diskStats = { total: 'N/A', used: 'N/A', free: 'N/A', percent: 0 };
    try {
      const stat = await fs.promises.statfs('.');
      const totalBytes = stat.blocks * stat.bsize;
      const freeBytes = stat.bavail * stat.bsize;
      const usedBytes = totalBytes - freeBytes;
      const totalDisk = Math.round(totalBytes / 1024 / 1024 / 1024);
      const freeDisk = Math.round(freeBytes / 1024 / 1024 / 1024);
      const usedDisk = Math.max(0, totalDisk - freeDisk);
      diskStats = {
        total: `${totalDisk} GB`,
        used: `${usedDisk} GB`,
        free: `${freeDisk} GB`,
        percent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0
      };
    } catch (e) {
      // Silently fail stats instead of crashing logs
    }

    return res.json({
      success: true,
      data: {
        status: dbLatencyMs < 500 ? 'Healthy' : 'Degraded',
        version: 'v1.4.2',
        dbLatency: `${dbLatencyMs}ms`,
        apiLatency: `${dbLatencyMs + 5}ms`,
        safaricomLatency: `${safaricomLatency}ms`,
        safaricomStatus,
        cpuLoad: `${cpuLoad}%`,
        incidentRate: '0%',
        uptime: process.uptime(),
        memoryUsage: `${memoryUsage}MB`,
        memoryCapacity: {
          total: `${totalMem} MB`,
          used: `${usedMem} MB`,
          free: `${freeMem} MB`,
          percent: Math.round((usedMem / totalMem) * 100)
        },
        diskCapacity: diskStats,
        performanceData,
        nodes,
        adminIpSecurity: {
          currentIP: req.clientIP || req.ip,
          isWhitelisted: true,
          whitelist: params.admin_whitelist_ips || [],
          enabled: params.admin_ip_whitelist_enabled !== false
        }
      }
    });
  } catch (err) {
    return res.json({ success: true, data: { status: 'Degraded', message: 'Database connection issue' } });
  }
};

export const getSubscriptions = async (req, res) => {
  const { search = '', status = '', planName = '', page = 1, limit = 10 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  try {
    // Keep expired paid & trial statuses synced before listing
    await db.query(`UPDATE subscription SET status = 1, updatedAt = NOW() WHERE status = 0 AND endDate IS NOT NULL AND endDate < NOW()`).catch(() => {});
    await db.query(`UPDATE subscription SET status = 1, updatedAt = NOW() WHERE status = 2 AND trialEndDate < NOW()`).catch(() => {});

    let query = `
        SELECT 
          s.*, 
          ANY_VALUE(t.businessName) as businessName, 
          ANY_VALUE(t.slug) as slug, 
          ANY_VALUE(t.referredById) as referredById,
          ANY_VALUE(u.email) as email, 
          ANY_VALUE(u.phone) as phone,
          ANY_VALUE(COALESCE(refU.name, refU2.name)) as referrerName,
          ANY_VALUE(COALESCE(refU.phone, refU2.phone)) as referrerPhone,
          ANY_VALUE(COALESCE(refU.email, refU2.email)) as referrerEmail,
          ANY_VALUE(COALESCE(refT.businessName, refT2.businessName)) as referrerBusinessName,
          ANY_VALUE(COALESCE(refT.referralCode, refT2.referralCode)) as referrerCode,
          (
            SELECT COALESCE(SUM(pay.amount), 0)
            FROM payment pay
            WHERE pay.tenantId = s.tenantId AND pay.transactionType = 'SUBSCRIPTION' AND pay.status = 0
          ) as totalPaid,
          (
            SELECT MAX(pay.createdAt)
            FROM payment pay
            WHERE pay.tenantId = s.tenantId AND pay.transactionType = 'SUBSCRIPTION' AND pay.status = 0
          ) as lastPaidAt
        FROM subscription s
        JOIN tenant t ON s.tenantId = t.id
        LEFT JOIN user u ON u.tenantId = t.id AND u.role = 'PROVIDER'
        LEFT JOIN user refU ON t.referredById = refU.id
        LEFT JOIN tenant refT ON refU.tenantId = refT.id
        LEFT JOIN tenant refT2 ON t.referredById = refT2.id
        LEFT JOIN user refU2 ON refT2.id = refU2.tenantId AND refU2.role = 'PROVIDER'
        WHERE 1=1
      `;

    const queryParams = [];

    if (search) {
      query += ` AND (t.businessName LIKE ? OR t.slug LIKE ?)`;
      queryParams.push(`%${search}%`, `%${search}%`);
    }

    // Admin uses 'status' text, convert to our db codes
    if (status) {
      let statusCode;
      if (status === 'ACTIVE') statusCode = 0;
      else if (status === 'INACTIVE' || status === 'EXPIRED') statusCode = 1;
      else if (status === 'TRIAL') statusCode = 2;

      if (statusCode !== undefined) {
        query += ` AND s.status = ?`;
        queryParams.push(statusCode);
      }
    }

    if (planName) {
      query += ` AND s.planName = ?`;
      queryParams.push(planName);
    }

    query += ` GROUP BY s.id ORDER BY s.createdAt DESC LIMIT ? OFFSET ?`;
    queryParams.push(Number(limit), offset);

    const [items] = await db.query(query, queryParams);

    const nowMs = Date.now();
    // Format for frontend
    const formattedItems = items.map(i => {
      const mappedStatus = i.status === 0 ? 'ACTIVE' : i.status === 2 ? 'TRIAL' : 'EXPIRED';
      const relevantEnd = mappedStatus === 'TRIAL' ? i.trialEndDate : i.endDate;
      const daysRemaining = relevantEnd
        ? Math.ceil((new Date(relevantEnd).getTime() - nowMs) / (1000 * 60 * 60 * 24))
        : null;

      const totalPaid = Number(i.totalPaid || 0);
      const split = i.referredById ? calculateReferrerSplit(totalPaid) : { hlynkShare: totalPaid, referrerShare: 0 };

      return {
        id: i.id,
        tenantId: i.tenantId,
        planName: i.planName,
        status: mappedStatus,
        startDate: i.startDate,
        endDate: i.endDate,
        trialEndDate: i.trialEndDate,
        isTrial: Boolean(i.isTrial),
        daysRemaining,
        customMonthlyPrice: i.customMonthlyPrice != null ? Number(i.customMonthlyPrice) : null,
        billingNote: i.billingNote || null,
        totalPaid,
        hlynk75Share: split.hlynkShare,
        referrer25Cut: split.referrerShare,
        lastPaidAt: i.lastPaidAt || null,
        referredById: i.referredById || null,
        referrer: i.referredById
          ? {
              id: i.referredById,
              name: i.referrerName || i.referrerBusinessName || 'Referrer',
              businessName: i.referrerBusinessName || null,
              phone: i.referrerPhone || null,
              email: i.referrerEmail || null,
              code: i.referrerCode || null,
            }
          : null,
        tenant: { businessName: i.businessName, slug: i.slug, email: i.email, phone: i.phone }
      };
    });

    let countQuery = `
      SELECT COUNT(DISTINCT s.id) as total 
      FROM subscription s
      JOIN tenant t ON s.tenantId = t.id
      WHERE 1=1
    `;
    const countParams = [];
    if (search) { countQuery += ` AND (t.businessName LIKE ? OR t.slug LIKE ?)`; countParams.push(`%${search}%`, `%${search}%`); }
    if (status) {
      let statusCode = status === 'ACTIVE' ? 0 : status === 'TRIAL' ? 2 : 1;
      countQuery += ` AND s.status = ?`; countParams.push(statusCode);
    }
    if (planName) { countQuery += ` AND s.planName = ?`; countParams.push(planName); }

    const [countRes] = await db.query(countQuery, countParams);
    const total = countRes[0].total;

    return res.json({
      success: true,
      data: {
        items: formattedItems,
        pagination: { total, pages: Math.ceil(total / Number(limit)), page: Number(page), limit: Number(limit) }
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch subscriptions' });
  }
};

export const impersonateUser = async (req, res) => {
  const { id } = req.params; // Target user ID
  const adminId = req.user.userId;

  try {
    const [users] = await db.query(`SELECT * FROM user WHERE id = ? LIMIT 1`, [id]);
    if (users.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
    const targetUser = users[0];

    // Log the impersonation event for security
    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
      VALUES (?, ?, ?, ?, 'Security', ?, NOW())
    `, [ulid(), targetUser.tenantId, adminId, 'Impersonation Access', `Super Admin access ${targetUser.email}`]);

    const sessionId = ulid();
    const payload = { userId: targetUser.id, tenantId: targetUser.tenantId, role: targetUser.role, sessionId, isImpersonation: true };

    // Impersonation access tokens are short-lived (2h max, no long-term refresh)
    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: '2h' });
    const refreshToken = jwt.sign(payload, REFRESH_SECRET, { expiresIn: '2h' });

    const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');

    try {
      await db.query(
        `INSERT INTO session (id, userId, token, userAgent, ipAddress, isActive, isImpersonation, createdAt, lastActive) VALUES (?, ?, ?, ?, ?, 1, 1, NOW(), NOW())`,
        [sessionId, targetUser.id, tokenHash, req.get('user-agent') || 'Admin Impersonation', req.ip || '0.0.0.0']
      );
    } catch (insertErr) {
      if (insertErr.code === 'ER_BAD_FIELD_ERROR' && insertErr.message?.includes('isImpersonation')) {
        await db.query(
          `INSERT INTO session (id, userId, token, userAgent, ipAddress, isActive, createdAt, lastActive) VALUES (?, ?, ?, ?, ?, 1, NOW(), NOW())`,
          [sessionId, targetUser.id, tokenHash, req.get('user-agent') || 'Admin Impersonation', req.ip || '0.0.0.0']
        );
      } else {
        throw insertErr;
      }
    }

    logSessionImpersonate({ adminUser: req.user, targetUser, sessionId, ipAddress: req.ip || '0.0.0.0' });

    res.cookie('__hlynk_rt', refreshToken, {
      httpOnly: true,
      secure: IS_PROD,
      sameSite: IS_PROD ? 'strict' : 'lax',
      path: '/api/v1/auth',
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });

    return res.json({
      success: true,
      data: {
        accessToken,
        // refreshToken NOT returned in body — impersonation sessions are short-lived and cookie-only
        user: {
          id: targetUser.id,
          name: targetUser.name,
          email: targetUser.email,
          role: targetUser.role,
          tenantId: targetUser.tenantId,
          photoUrl: targetUser.photoUrl,
          isImpersonation: true
        }
      }
    });
  } catch (err) {
    console.error('[IMPERSONATE]', err);
    return res.status(500).json({ success: false, message: 'Impersonation failed.' });
  }
};

export const getUsers = async (req, res) => {
  const { search = '', role = '', page = 1, limit = 5 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  try {
    let query = `
      SELECT u.id, u.tenantId, u.name, u.email, u.phone, u.role, u.photoUrl, u.createdAt,
             t.businessName, t.slug as tenantSlug
      FROM user u
      LEFT JOIN tenant t ON u.tenantId = t.id
      WHERE 1=1
    `;
    const queryParams = [];

    if (search) {
      query += ` AND (u.name LIKE ? OR u.email LIKE ? OR u.phone LIKE ? OR t.businessName LIKE ?)`;
      queryParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    if (role) {
      query += ` AND u.role = ?`;
      queryParams.push(role);
    }

    query += ` ORDER BY u.createdAt DESC LIMIT ? OFFSET ?`;
    queryParams.push(Number(limit), offset);

    const [items] = await db.query(query, queryParams);

    let countQuery = `
      SELECT COUNT(*) as total 
      FROM user u 
      LEFT JOIN tenant t ON u.tenantId = t.id 
      WHERE 1=1
    `;
    const countParams = [];
    if (search) { 
      countQuery += ` AND (u.name LIKE ? OR u.email LIKE ? OR u.phone LIKE ? OR t.businessName LIKE ?)`; 
      countParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`); 
    }
    if (role) { countQuery += ` AND u.role = ?`; countParams.push(role); }

    const [countRes] = await db.query(countQuery, countParams);
    const total = countRes[0].total;

    return res.json({
      success: true,
      data: {
        items,
        pagination: { total, pages: Math.ceil(total / Number(limit)), page: Number(page), limit: Number(limit) }
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch users' });
  }
};

export const deleteUser = async (req, res) => {
  try {
    const [u] = await db.query(`SELECT name, email, role, tenantId FROM user WHERE id = ?`, [req.params.id]);
    if (u.length > 0 && u[0].role === 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'Cannot delete Super Admin' });
    }
    const userName = u[0]?.name || u[0]?.email || 'User';
    const userEmail = u[0]?.email || null;
    const targetUserId = req.params.id;
    const userRole = u[0]?.role;
    const userTenantId = u[0]?.tenantId;
    let userBusinessName = null;
    if (userTenantId) {
      const [tRow] = await db.query(`SELECT businessName FROM tenant WHERE id = ? LIMIT 1`, [userTenantId]).catch(() => [[]]);
      userBusinessName = tRow?.[0]?.businessName || null;
    }

    // Purge user sessions and push tokens immediately
    await db.query(`DELETE FROM session WHERE userId = ?`, [targetUserId]).catch(() => {});
    await db.query(`DELETE FROM push_subscriptions WHERE userId = ?`, [targetUserId]).catch(() => {});

    // If user is a PROVIDER and owns a tenant, check if any other users exist
    if (userRole === 'PROVIDER' && userTenantId) {
      const [otherUsers] = await db.query(`SELECT COUNT(*) as cnt FROM user WHERE tenantId = ? AND id != ?`, [userTenantId, targetUserId]);
      if (Number(otherUsers[0]?.cnt || 0) === 0) {
        // Purge the entire tenant so no ghost business or orphan data remains
        const connection = await db.getConnection();
        try {
          await connection.query('SET FOREIGN_KEY_CHECKS = 0');
          await connection.beginTransaction();

          await connection.query(`DELETE FROM saleitem WHERE saleId IN (SELECT id FROM sale WHERE tenantId = ?)`, [userTenantId]).catch(() => {});
          const tenantTables = [
            'sale', 'receipt', 'product', 'service', 'resource', 'operation', 'event', 'expense',
            'customer', 'payment', 'payout', 'partnercommission', 'subscription', 'provider',
            'push_subscriptions', 'aireport', 'b2clog', 'kcblog', 'mpesalog', 'platformreview',
            'systemevent', 'systemnotification', 'notification', 'activitylog'
          ];
          for (const tbl of tenantTables) {
            await connection.query(`DELETE FROM \`${tbl}\` WHERE tenantId = ?`, [userTenantId]).catch(() => {});
          }
          await connection.query(`DELETE FROM notification WHERE relatedTenantId = ?`, [userTenantId]).catch(() => {});
          await connection.query(`DELETE FROM user WHERE id = ?`, [targetUserId]);
          await connection.query(`DELETE FROM tenant WHERE id = ?`, [userTenantId]);

          await connection.commit();
          await connection.query('SET FOREIGN_KEY_CHECKS = 1');
        } catch (e) {
          await connection.rollback().catch(() => {});
          await connection.query('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
        } finally {
          connection.release();
        }
      } else {
        await db.query(`DELETE FROM user WHERE id = ?`, [targetUserId]);
      }
    } else {
      await db.query(`DELETE FROM user WHERE id = ?`, [targetUserId]);
    }

    // Log Action
    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
      VALUES (?, 'SYSTEM', ?, 'User Deleted', 'Danger', ?, NOW())
    `, [ulid(), req.user?.userId || 'SYSTEM', `Deleted user ID: ${targetUserId} (${userName})`]);

    try {
      await createAdminNotification({
        title: '🔴 User Account Deleted',
        message: `User '${userName}' was permanently removed by Admin.`,
        type: 'danger',
        data: { url: '/admin/user-operations' }
      });
    } catch (e) { }

    if (userEmail) {
      sendAccountDeletedEmail({
        email: userEmail,
        name: u[0]?.name,
        businessName: userBusinessName,
        deletedBy: 'admin'
      }).catch((e) => console.error('⚠️  Farewell email failed (admin deleteUser):', e?.message || e));
    }

    return res.json({ success: true, message: 'User permanently deleted and session invalidated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete user: ' + err.message });
  }
};

export const getSessions = async (req, res) => {
  try {
    const [sessions] = await db.query(`
      SELECT 
        s.id, s.ipAddress, s.userAgent, s.isActive, s.createdAt, s.lastActive,
        u.id as userId, u.name, u.email, u.role, u.photoUrl,
        t.id as tenantId, t.businessName, t.slug as tenantSlug
      FROM session s
      JOIN user u ON s.userId = u.id
      LEFT JOIN tenant t ON u.tenantId = t.id
      WHERE s.isActive = 1 AND s.lastActive >= NOW() - INTERVAL 30 MINUTE
      ORDER BY s.lastActive DESC
      LIMIT 100
    `);

    const formattedSessions = sessions.map(s => {
      const device = parseDevice(s.userAgent);
      return {
        id: s.id,
        ipAddress: s.ipAddress,
        userAgent: s.userAgent,
        device,
        isActive: s.isActive,
        createdAt: s.createdAt,
        lastActive: s.lastActive,
        user: {
          id: s.userId,
          name: s.name,
          email: s.email,
          role: s.role,
          photoUrl: s.photoUrl,
          businessName: s.businessName || 'Platform',
          tenantId: s.tenantId,
          tenantSlug: s.tenantSlug
        }
      };
    });

    return res.json({ success: true, data: formattedSessions });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch sessions' });
  }
};

export const terminateSession = async (req, res) => {
  try {
    const [sess] = await db.query(
      `SELECT s.id, u.name as userName FROM session s JOIN user u ON s.userId = u.id WHERE s.id = ?`,
      [req.params.id]
    );
    await db.query(`UPDATE session SET isActive = 0 WHERE id = ?`, [req.params.id]);
    logSessionTerminate({
      adminName: req.user?.name,
      sessionId: req.params.id,
      targetUserName: sess[0]?.userName
    });
    return res.json({ success: true, message: 'Session terminated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to terminate session' });
  }
};

export const getUserActivity = async (req, res) => {
  try {
    const [user] = await db.query(`SELECT email FROM user WHERE id = ?`, [req.params.id]);
    let logs = [];
    if (user.length > 0) {
      [logs] = await db.query(`
        SELECT id, action, details, createdAt 
        FROM activitylog 
        WHERE details LIKE ? OR logName LIKE ?
        ORDER BY createdAt DESC LIMIT 50
      `, [`%${user[0].email}%`, `%${user[0].email}%`]);
    }
    return res.json({ success: true, data: logs });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch activity' });
  }
};

export const getUserFinancialValue = async (req, res) => {
  const { id } = req.params;

  try {
    // 1. Fetch user & associated tenant
    const [[user]] = await db.query(`
      SELECT u.id, u.tenantId, u.name, u.email, u.phone, u.role, u.photoUrl, u.createdAt,
             t.id as businessId, t.businessName, t.slug as tenantSlug, 
             IFNULL(pr.category, t.businessType) as category, 
             s.planName, 
             t.isActive as tenantIsActive
      FROM user u
      LEFT JOIN tenant t ON u.tenantId = t.id
      LEFT JOIN provider pr ON t.id = pr.tenantId
      LEFT JOIN subscription s ON t.id = s.tenantId
      WHERE u.id = ?
    `, [id]);

    let tenantId = user?.tenantId;
    let targetUser = user;

    // Fallback: If not found by user id, check if id is actually a tenantId (for provider business views)
    if (!targetUser) {
      const [[tenant]] = await db.query(`
        SELECT t.id as businessId, t.id as tenantId, t.businessName, t.slug as tenantSlug, 
               IFNULL(pr.category, t.businessType) as category, 
               s.planName, 
               t.isActive as tenantIsActive,
               u.id, u.name, u.email, u.phone, u.role, u.photoUrl, u.createdAt
        FROM tenant t
        LEFT JOIN provider pr ON t.id = pr.tenantId
        LEFT JOIN subscription s ON t.id = s.tenantId
        LEFT JOIN user u ON (u.tenantId = t.id AND u.role = 'PROVIDER')
        WHERE t.id = ?
        LIMIT 1
      `, [id]);

      if (tenant) {
        tenantId = tenant.businessId;
        targetUser = tenant;
      } else {
        return res.status(404).json({ success: false, message: 'User or provider business not found' });
      }
    }

    if (!tenantId) {
      return res.json({
        success: true,
        data: {
          user: targetUser,
          hasBusiness: false,
          stockValue: { costValue: 0, retailValue: 0, potentialProfit: 0, totalItems: 0, totalUnits: 0, lowStockCount: 0, outOfStockCount: 0 },
          profit: { allTimeGrossProfit: 0, mtdGrossProfit: 0, todayGrossProfit: 0, totalRevenue: 0, mtdRevenue: 0, todayRevenue: 0, totalSalesCount: 0, marginPercent: 0 },
          loss: { totalExpenses: 0, mtdExpenses: 0, expenseCount: 0, netLoss: 0, isLoss: false },
          netProfit: 0,
          mtdNetProfit: 0,
          summary: { stockValue: 0, profit: 0, loss: 0, netProfit: 0, isLoss: false }
        }
      });
    }

    // 2. STOCK VALUE (Inventory Valuation)
    const [[stockRes]] = await db.query(`
      SELECT 
        COUNT(*) as totalItems,
        IFNULL(SUM(stockLevel), 0) as totalUnits,
        IFNULL(SUM(buyingPrice * stockLevel), 0) as costValue,
        IFNULL(SUM(price * stockLevel), 0) as retailValue,
        IFNULL(SUM((price - buyingPrice) * stockLevel), 0) as potentialProfit,
        COUNT(CASE WHEN IFNULL(trackStock, 0) = 1 AND stockLevel > 0 AND stockLevel <= IFNULL(minLevel, 5) THEN 1 END) as lowStockCount,
        COUNT(CASE WHEN IFNULL(trackStock, 0) = 1 AND stockLevel <= 0 THEN 1 END) as outOfStockCount
      FROM product
      WHERE tenantId = ? AND IFNULL(type, 'GOOD') != 'SERVICE'
    `, [tenantId]);

    // 3. PROFIT (Sales & Gross Profit)
    let allTimeGrossProfit = 0;
    let totalRevenue = 0;
    let totalSalesCount = 0;
    try {
      const [[saleProfitRes]] = await db.query(`
        SELECT 
          IFNULL(SUM((si.price - IFNULL(si.buyingPrice, 0)) * si.quantity), 0) as grossProfit,
          IFNULL(SUM(s.totalAmount), 0) as totalRevenue,
          COUNT(DISTINCT s.id) as totalSalesCount
        FROM sale s
        JOIN saleitem si ON s.id = si.saleId
        WHERE s.tenantId = ? AND s.status = 0
      `, [tenantId]);
      allTimeGrossProfit = Number(saleProfitRes?.grossProfit || 0);
      totalRevenue = Number(saleProfitRes?.totalRevenue || 0);
      totalSalesCount = Number(saleProfitRes?.totalSalesCount || 0);
    } catch (e) {
      const [[joinProfitRes]] = await db.query(`
        SELECT 
          IFNULL(SUM((si.price - IFNULL(p.buyingPrice, 0)) * si.quantity), 0) as grossProfit,
          IFNULL(SUM(s.totalAmount), 0) as totalRevenue,
          COUNT(DISTINCT s.id) as totalSalesCount
        FROM sale s
        JOIN saleitem si ON s.id = si.saleId
        LEFT JOIN product p ON si.productId = p.id
        WHERE s.tenantId = ? AND s.status = 0
      `, [tenantId]);
      allTimeGrossProfit = Number(joinProfitRes?.grossProfit || 0);
      totalRevenue = Number(joinProfitRes?.totalRevenue || 0);
      totalSalesCount = Number(joinProfitRes?.totalSalesCount || 0);
    }

    // MTD Gross Profit (Month-to-date EAT)
    let mtdGrossProfit = 0;
    let mtdRevenue = 0;
    try {
      const [[mtdProfitRes]] = await db.query(`
        SELECT 
          IFNULL(SUM((si.price - IFNULL(si.buyingPrice, 0)) * si.quantity), 0) as grossProfit,
          IFNULL(SUM(s.totalAmount), 0) as revenue
        FROM sale s
        JOIN saleitem si ON s.id = si.saleId
        WHERE s.tenantId = ? AND s.status = 0
          AND DATE(CONVERT_TZ(s.createdAt, '+00:00', '+03:00')) >= DATE_FORMAT(CONVERT_TZ(NOW(), '+00:00', '+03:00'), '%Y-%m-01')
      `, [tenantId]);
      mtdGrossProfit = Number(mtdProfitRes?.grossProfit || 0);
      mtdRevenue = Number(mtdProfitRes?.revenue || 0);
    } catch (e) {
      const [[joinMtdRes]] = await db.query(`
        SELECT 
          IFNULL(SUM((si.price - IFNULL(p.buyingPrice, 0)) * si.quantity), 0) as grossProfit,
          IFNULL(SUM(s.totalAmount), 0) as revenue
        FROM sale s
        JOIN saleitem si ON s.id = si.saleId
        LEFT JOIN product p ON si.productId = p.id
        WHERE s.tenantId = ? AND s.status = 0
          AND DATE(CONVERT_TZ(s.createdAt, '+00:00', '+03:00')) >= DATE_FORMAT(CONVERT_TZ(NOW(), '+00:00', '+03:00'), '%Y-%m-01')
      `, [tenantId]);
      mtdGrossProfit = Number(joinMtdRes?.grossProfit || 0);
      mtdRevenue = Number(joinMtdRes?.revenue || 0);
    }

    // Today Gross Profit (Today EAT)
    let todayGrossProfit = 0;
    let todayRevenue = 0;
    try {
      const [[todayRes]] = await db.query(`
        SELECT 
          IFNULL(SUM((si.price - IFNULL(si.buyingPrice, 0)) * si.quantity), 0) as grossProfit,
          IFNULL(SUM(s.totalAmount), 0) as revenue
        FROM sale s
        JOIN saleitem si ON s.id = si.saleId
        WHERE s.tenantId = ? AND s.status = 0
          AND DATE(CONVERT_TZ(s.createdAt, '+00:00', '+03:00')) = CURDATE()
      `, [tenantId]);
      todayGrossProfit = Number(todayRes?.grossProfit || 0);
      todayRevenue = Number(todayRes?.revenue || 0);
    } catch (e) {
      const [[joinTodayRes]] = await db.query(`
        SELECT 
          IFNULL(SUM((si.price - IFNULL(p.buyingPrice, 0)) * si.quantity), 0) as grossProfit,
          IFNULL(SUM(s.totalAmount), 0) as revenue
        FROM sale s
        JOIN saleitem si ON s.id = si.saleId
        LEFT JOIN product p ON si.productId = p.id
        WHERE s.tenantId = ? AND s.status = 0
          AND DATE(CONVERT_TZ(s.createdAt, '+00:00', '+03:00')) = CURDATE()
      `, [tenantId]);
      todayGrossProfit = Number(joinTodayRes?.grossProfit || 0);
      todayRevenue = Number(joinTodayRes?.revenue || 0);
    }

    // 4. LOSS (Expenses & Cost Outflows)
    const [[allTimeExpRes]] = await db.query(`
      SELECT IFNULL(SUM(amount), 0) as total, COUNT(*) as count FROM expense WHERE tenantId = ?
    `, [tenantId]);
    const totalExpenses = Number(allTimeExpRes?.total || 0);
    const expenseCount = Number(allTimeExpRes?.count || 0);

    const [[mtdExpRes]] = await db.query(`
      SELECT IFNULL(SUM(amount), 0) as total FROM expense
      WHERE tenantId = ?
        AND DATE(CONVERT_TZ(createdAt, '+00:00', '+03:00')) >= DATE_FORMAT(CONVERT_TZ(NOW(), '+00:00', '+03:00'), '%Y-%m-01')
    `, [tenantId]);
    const mtdExpenses = Number(mtdExpRes?.total || 0);

    // Net Profit & Loss Calculation
    const netProfit = allTimeGrossProfit - totalExpenses;
    const mtdNetProfit = mtdGrossProfit - mtdExpenses;
    const isNetLoss = netProfit < 0;
    const netLossAmount = isNetLoss ? Math.abs(netProfit) : 0;
    const marginPercent = totalRevenue > 0 ? Number(((allTimeGrossProfit / totalRevenue) * 100).toFixed(1)) : 0;

    return res.json({
      success: true,
      data: {
        user: targetUser,
        hasBusiness: true,
        stockValue: {
          costValue: Number(stockRes?.costValue || 0),
          retailValue: Number(stockRes?.retailValue || 0),
          potentialProfit: Number(stockRes?.potentialProfit || 0),
          totalItems: Number(stockRes?.totalItems || 0),
          totalUnits: Number(stockRes?.totalUnits || 0),
          lowStockCount: Number(stockRes?.lowStockCount || 0),
          outOfStockCount: Number(stockRes?.outOfStockCount || 0)
        },
        profit: {
          allTimeGrossProfit,
          mtdGrossProfit,
          todayGrossProfit,
          totalRevenue,
          mtdRevenue,
          todayRevenue,
          totalSalesCount,
          marginPercent
        },
        loss: {
          totalExpenses,
          mtdExpenses,
          expenseCount,
          netLoss: netLossAmount,
          isLoss: isNetLoss
        },
        netProfit,
        mtdNetProfit,
        summary: {
          stockValue: Number(stockRes?.costValue || 0),
          retailStockValue: Number(stockRes?.retailValue || 0),
          profit: allTimeGrossProfit,
          loss: totalExpenses,
          netProfit: netProfit,
          isLoss: isNetLoss
        }
      }
    });
  } catch (err) {
    console.error('[GET USER FINANCIAL VALUE]', err);
    return res.status(500).json({ success: false, message: 'Failed to calculate user financial value' });
  }
};

export const upgradePlan = async (req, res) => {
  const { id } = req.params; // tenantId
  const rawPlan = req.body.planName || req.body.plan || 'MAX';
  const planName = String(rawPlan).toUpperCase();
  const {
    days,
    extraDays,
    exactEndDate,
    mode = 'KEEP_OR_30',
    customMonthlyPrice,
    billingNote,
    referredById,
    referrerCode,
    recordPayment,
    reason
  } = req.body;

  try {
    const [subs] = await db.query(`SELECT * FROM subscription WHERE tenantId = ? LIMIT 1`, [id]);
    if (subs.length === 0) {
      return res.status(404).json({ success: false, message: 'Subscription not found for this tenant' });
    }

    const sub = subs[0];
    const now = new Date();
    const numDaysInput = days !== undefined ? days : extraDays;
    const requestedDays = numDaysInput !== undefined && numDaysInput !== null && numDaysInput !== '' ? Number(numDaysInput) : null;

    if (requestedDays !== null && isNaN(requestedDays)) {
      return res.status(400).json({ success: false, message: 'Valid number of days required' });
    }

    const isTrialMode = planName === 'TRIAL' || mode === 'TRIAL';
    const targetPlan = isTrialMode
      ? (['PLUS', 'MAX'].includes(String(sub.planName || '').toUpperCase()) ? String(sub.planName).toUpperCase() : 'MAX')
      : (['PLUS', 'MAX', 'LITE'].includes(planName) ? planName : 'MAX');

    let newEndDate;
    if (exactEndDate) {
      const parsedEnd = new Date(exactEndDate);
      if (isNaN(parsedEnd.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid expiry date' });
      }
      parsedEnd.setHours(23, 59, 59, 999);
      newEndDate = parsedEnd;
    } else if (requestedDays !== null) {
      const currentActiveEnd = isTrialMode
        ? (sub.trialEndDate ? new Date(sub.trialEndDate) : null)
        : (sub.endDate ? new Date(sub.endDate) : null);
      const baseDate = mode === 'SET_FROM_TODAY'
        ? now
        : (currentActiveEnd && !isNaN(currentActiveEnd.getTime()) && currentActiveEnd > now ? currentActiveEnd : now);
      newEndDate = new Date(baseDate);
      newEndDate.setDate(newEndDate.getDate() + requestedDays);
    } else {
      const existingEnd = sub.endDate ? new Date(sub.endDate) : null;
      newEndDate = existingEnd && existingEnd > now ? existingEnd : new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    }

    const newStatus = isTrialMode ? (newEndDate > now ? 2 : 1) : (newEndDate > now ? 0 : 1);
    const displayPlan = isTrialMode ? 'Free Trial' : getPlanDisplayName(targetPlan);

    const updateFields = ['planName = ?', 'status = ?', 'updatedAt = NOW()'];
    const updateParams = [targetPlan, newStatus];

    if (isTrialMode) {
      updateFields.push('isTrial = 1', 'trialEndDate = ?', 'endDate = NULL');
      updateParams.push(newEndDate);
    } else {
      updateFields.push('isTrial = 0', 'endDate = ?', 'startDate = COALESCE(startDate, NOW())');
      updateParams.push(newEndDate);
    }

    if (customMonthlyPrice !== undefined) {
      const cleanRate = customMonthlyPrice === null || customMonthlyPrice === '' ? null : Number(customMonthlyPrice);
      if (cleanRate !== null && (isNaN(cleanRate) || cleanRate < 0)) {
        return res.status(400).json({ success: false, message: 'Custom monthly rate must be zero or positive' });
      }
      updateFields.push('customMonthlyPrice = ?');
      updateParams.push(cleanRate && cleanRate > 0 ? cleanRate : null);
    }

    if (billingNote !== undefined) {
      updateFields.push('billingNote = ?');
      updateParams.push(billingNote ? String(billingNote).trim().slice(0, 255) : null);
    }

    updateParams.push(id);
    await db.query(`UPDATE subscription SET ${updateFields.join(', ')} WHERE tenantId = ?`, updateParams);

    if (isTrialMode) {
      await db.query(`UPDATE tenant SET isTrial = 1, updatedAt = NOW() WHERE id = ?`, [id]);
    } else if (newStatus === 0) {
      await db.query(`UPDATE tenant SET isTrial = 0, updatedAt = NOW() WHERE id = ?`, [id]);
    }

    // Assign or clear referrer attribution when requested by Admin
    if (referredById !== undefined || referrerCode !== undefined) {
      let resolvedRefId = null;
      const candidateRef = referrerCode ? String(referrerCode).trim() : (referredById ? String(referredById).trim() : '');
      if (candidateRef) {
        const [refLookup] = await db.query(
          `SELECT u.id as userId, t.id as tenantId
           FROM tenant t
           LEFT JOIN user u ON u.tenantId = t.id AND u.role = 'PROVIDER'
           WHERE t.id = ? OR u.id = ? OR UPPER(t.referralCode) = UPPER(?)
           LIMIT 1`,
          [candidateRef, candidateRef, candidateRef]
        );
        if (refLookup.length === 0) {
          return res.status(404).json({ success: false, message: 'Selected referrer / referral code was not found' });
        }
        if (refLookup[0].tenantId === id) {
          return res.status(400).json({ success: false, message: 'A business cannot be linked as its own referrer' });
        }
        resolvedRefId = refLookup[0].userId || refLookup[0].tenantId;
      }
      await db.query(`UPDATE tenant SET referredById = ?, updatedAt = NOW() WHERE id = ?`, [resolvedRefId, id]);
    }

    // Optionally record an offline / agreed payment alongside activation
    let paymentId = null;
    if (recordPayment && Number(recordPayment.amount) > 0 && !isTrialMode) {
      const paidAmount = Number(recordPayment.amount);
      const receipt = String(recordPayment.receipt || `ADM-${Date.now().toString().slice(-6)}`).trim().toUpperCase();
      const methodLabel = String(recordPayment.method || 'Direct').trim();
      const ref = `SUB-ADM-${id.slice(-6).toUpperCase()}-${Date.now().toString().slice(-4)}`;
      paymentId = ulid();
      const rewardDays = requestedDays && requestedDays > 0 ? requestedDays : 30;

      await db.query(`
        INSERT INTO payment (id, tenantId, amount, phone, plan, status, reference, mpesaReceipt, transactionType, message, createdAt, meta)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'SUBSCRIPTION', ?, NOW(), ?)
      `, [
        paymentId,
        id,
        paidAmount,
        recordPayment.phone || methodLabel.toUpperCase(),
        targetPlan,
        ref,
        receipt,
        `Recorded by Admin (${methodLabel})`,
        JSON.stringify({ daysToReward: rewardDays, recordedBy: req.user?.userId || 'admin', method: methodLabel })
      ]);

      // Automatically credit 25% referral cut (75% hlynk / 25% referrer) if tenant is attributed
      await recordReferralCommission({
        connection: db,
        tenantId: id,
        paymentId,
        paidAmount,
        plan: targetPlan
      });
    }

    const notifTitle = isTrialMode ? '⏳ Trial Extended!' : '🎉 Package Updated!';
    const notifMsg = isTrialMode
      ? `Your hlynk trial is active through ${newEndDate.toDateString()}.${reason ? ` ${reason}` : ''}`
      : `Your ${displayPlan} package is active through ${newEndDate.toDateString()}.${reason ? ` ${reason}` : ''}`;

    await createNotification({
      tenantId: id,
      title: notifTitle,
      message: notifMsg,
      type: 'success',
      data: { url: '/dashboard/subscription' }
    });

    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
      VALUES (?, ?, ?, 'Package Activated', 'Billing', ?, NOW())
    `, [
      ulid(),
      id,
      req.user?.userId || 'system',
      `${isTrialMode ? 'Trial' : targetPlan} set until ${newEndDate.toISOString()}${paymentId ? ` (Payment ${Number(recordPayment.amount)} recorded)` : ''}${reason ? ` — ${reason}` : ''}`
    ]);

    return res.json({
      success: true,
      message: `${displayPlan} active through ${newEndDate.toDateString()}`,
      data: {
        planName: targetPlan,
        status: newStatus,
        endDate: newEndDate,
        paymentId
      }
    });
  } catch (err) {
    console.error('Upgrade Plan Error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to update subscription' });
  }
};

export const suspendTenant = async (req, res) => {
  const tenantId = req.params.id;
  try {
    await db.query(`UPDATE tenant SET isActive = 0 WHERE id = ?`, [tenantId]);
    await db.query(`UPDATE user SET isActive = 0 WHERE tenantId = ?`, [tenantId]);

    // Notify Tenant
    await createNotification({
      tenantId,
      title: '⚠️ Account Suspended',
      message: 'Your account has been temporarily suspended by hlynk. Contact us if you believe this is an error.',
      type: 'warning',
      data: { url: '/dashboard/subscription' }
    });

    // Log Action
    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
      VALUES (?, ?, ?, 'Tenant Suspended', 'Security', ?, NOW())
    `, [ulid(), tenantId, req.user.userId, 'Tenant and all associated users suspended by Admin']);

    return res.json({ success: true, message: 'Tenant suspended' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to suspend tenant' });
  }
};

export const activateTenant = async (req, res) => {
  const tenantId = req.params.id;
  try {
    await db.query(`UPDATE tenant SET isActive = 1 WHERE id = ?`, [tenantId]);
    await db.query(`UPDATE user SET isActive = 1 WHERE tenantId = ?`, [tenantId]);

    // Notify Tenant
    await createNotification({
      tenantId,
      title: '✅ Account Reactivated',
      message: 'Great news! Your hlynk account has been reactivated. You can resume all operations now.',
      type: 'success',
      data: { url: '/dashboard' }
    });

    // Log Action
    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
      VALUES (?, ?, ?, 'Tenant Activated', 'Security', ?, NOW())
    `, [ulid(), tenantId, req.user.userId, 'Tenant and all associated users activated by Admin']);

    return res.json({ success: true, message: 'Tenant activated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to activate tenant' });
  }
};

export const extendSubscriptionDays = async (req, res) => {
  // Delegate to upgradePlan which cleanly supports days, exactEndDate, mode, customMonthlyPrice, trial/paid & optional payment recording
  return upgradePlan(req, res);
};

export const getPendingSubscriptionPayments = async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT
        p.id, p.tenantId, p.amount, p.phone, p.plan, p.mpesaReceipt, p.reference, p.message, p.createdAt, p.meta,
        t.businessName, t.slug,
        ANY_VALUE(u.name) as ownerName,
        ANY_VALUE(u.phone) as ownerPhone,
        ANY_VALUE(u.email) as ownerEmail,
        ANY_VALUE(s.planName) as currentPlan,
        ANY_VALUE(s.status) as subStatus,
        ANY_VALUE(s.endDate) as currentEndDate,
        ANY_VALUE(s.customMonthlyPrice) as customMonthlyPrice
      FROM payment p
      JOIN tenant t ON p.tenantId = t.id
      LEFT JOIN user u ON u.tenantId = t.id AND u.role = 'PROVIDER'
      LEFT JOIN subscription s ON s.tenantId = t.id
      WHERE p.transactionType = 'SUBSCRIPTION' AND p.status = 2
      GROUP BY p.id
      ORDER BY p.createdAt DESC
    `);

    const formatted = rows.map(r => {
      let meta = {};
      try {
        meta = typeof r.meta === 'string' ? JSON.parse(r.meta) : (r.meta || {});
      } catch (_) {}
      return {
        ...r,
        amount: Number(r.amount || 0),
        customMonthlyPrice: r.customMonthlyPrice != null ? Number(r.customMonthlyPrice) : null,
        daysToReward: Number(meta.daysToReward || 30),
        months: Number(meta.months || 1),
        isManual: Boolean(meta.isManual || String(r.reference || '').startsWith('SUB-MAN-'))
      };
    });

    return res.json({ success: true, data: formatted });
  } catch (err) {
    console.error('[PENDING-SUB-PAYMENTS] Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load pending subscription payments' });
  }
};

export const approveSubscriptionPayment = async (req, res) => {
  const { paymentId } = req.params;
  const { plan, days, amount, customMonthlyPrice, billingNote } = req.body;

  try {
    const [payments] = await db.query(
      `SELECT * FROM payment WHERE id = ? AND transactionType = 'SUBSCRIPTION' LIMIT 1`,
      [paymentId]
    );
    if (payments.length === 0) {
      return res.status(404).json({ success: false, message: 'Subscription payment not found' });
    }

    const payment = payments[0];
    if (payment.status !== 2) {
      return res.status(400).json({ success: false, message: 'Only pending payments can be approved' });
    }

    let meta = {};
    try {
      meta = typeof payment.meta === 'string' ? JSON.parse(payment.meta) : (payment.meta || {});
    } catch (_) {}

    const finalPlan = plan && ['PLUS', 'MAX'].includes(String(plan).toUpperCase())
      ? String(plan).toUpperCase()
      : payment.plan;
    const finalDays = days && Number(days) > 0 ? Number(days) : Number(meta.daysToReward || 30);
    const finalAmount = amount !== undefined && amount !== '' && !isNaN(Number(amount))
      ? Number(amount)
      : Number(payment.amount || 0);

    meta.daysToReward = finalDays;
    meta.approvedBy = req.user?.userId || 'admin';

    await db.query(
      `UPDATE payment SET plan = ?, amount = ?, meta = ?, updatedAt = NOW() WHERE id = ?`,
      [finalPlan, finalAmount, JSON.stringify(meta), paymentId]
    );

    if (customMonthlyPrice !== undefined || billingNote !== undefined) {
      const subUpdates = [];
      const subParams = [];
      if (customMonthlyPrice !== undefined) {
        const rate = customMonthlyPrice === null || customMonthlyPrice === '' ? null : Number(customMonthlyPrice);
        subUpdates.push('customMonthlyPrice = ?');
        subParams.push(rate && rate > 0 ? rate : null);
      }
      if (billingNote !== undefined) {
        subUpdates.push('billingNote = ?');
        subParams.push(billingNote ? String(billingNote).trim().slice(0, 255) : null);
      }
      if (subUpdates.length > 0) {
        subParams.push(payment.tenantId);
        await db.query(`UPDATE subscription SET ${subUpdates.join(', ')}, updatedAt = NOW() WHERE tenantId = ?`, subParams);
      }
    }

    await handlePaymentCallback(
      payment.reference,
      payment.mpesaReceipt || `ADMIN-${Date.now().toString().slice(-6)}`,
      true,
      'Verified & activated by Admin'
    );

    return res.json({
      success: true,
      message: `Payment verified and ${getPlanDisplayName(finalPlan)} extended by ${finalDays} days`
    });
  } catch (err) {
    console.error('[APPROVE-SUB-PAYMENT] Error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to approve payment' });
  }
};

export const rejectSubscriptionPayment = async (req, res) => {
  const { paymentId } = req.params;
  const { reason } = req.body;

  try {
    const [payments] = await db.query(
      `SELECT * FROM payment WHERE id = ? AND transactionType = 'SUBSCRIPTION' LIMIT 1`,
      [paymentId]
    );
    if (payments.length === 0) {
      return res.status(404).json({ success: false, message: 'Subscription payment not found' });
    }
    const payment = payments[0];
    if (payment.status !== 2) {
      return res.status(400).json({ success: false, message: 'Only pending payments can be rejected' });
    }

    const rejectMsg = String(reason || 'Transaction code could not be confirmed. Please check and resubmit or contact support.').trim();
    await db.query(`UPDATE payment SET status = 1, message = ?, updatedAt = NOW() WHERE id = ?`, [rejectMsg, paymentId]);

    await createNotification({
      tenantId: payment.tenantId,
      title: '⚠️ Payment Verification Declined',
      message: rejectMsg,
      type: 'warning',
      data: { url: '/dashboard/subscription?tab=history' }
    });

    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt)
      VALUES (?, ?, ?, 'Payment Rejected', 'Billing', ?, NOW())
    `, [ulid(), payment.tenantId, req.user?.userId || 'system', `Declined receipt ${payment.mpesaReceipt || payment.reference}: ${rejectMsg}`]);

    return res.json({ success: true, message: 'Pending payment declined' });
  } catch (err) {
    console.error('[REJECT-SUB-PAYMENT] Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reject payment' });
  }
};

export const sendSubscriptionStkPrompt = async (req, res) => {
  const { id } = req.params; // tenantId
  const { phone, amount, plan, days = 30, saveAgreedRate = false, billingNote } = req.body;

  try {
    const [subs] = await db.query(`SELECT * FROM subscription WHERE tenantId = ? LIMIT 1`, [id]);
    if (subs.length === 0) {
      return res.status(404).json({ success: false, message: 'Subscription not found for this business' });
    }
    const sub = subs[0];

    const [ownerRows] = await db.query(
      `SELECT name, phone FROM user WHERE tenantId = ? AND role = 'PROVIDER' ORDER BY createdAt ASC LIMIT 1`,
      [id]
    );
    const [provRows] = await db.query(
      `SELECT phone, businessName FROM provider WHERE tenantId = ? LIMIT 1`,
      [id]
    );
    const [tenantRows] = await db.query(`SELECT businessName FROM tenant WHERE id = ? LIMIT 1`, [id]);

    const targetPhone = phone || ownerRows[0]?.phone || provRows[0]?.phone;
    if (!targetPhone) {
      return res.status(400).json({ success: false, message: 'No associated phone number found for this business. Please enter a phone number.' });
    }

    const daysNum = Math.max(1, Number(days) || 30);
    const agreedRate = sub.customMonthlyPrice != null ? Number(sub.customMonthlyPrice) : 0;
    const explicitAmount = amount !== undefined && amount !== '' ? Number(amount) : 0;
    const finalAmount = explicitAmount > 0 ? explicitAmount : agreedRate;

    if (!(finalAmount > 0)) {
      return res.status(400).json({ success: false, message: 'Please enter the agreed payment amount (KES) to send an STK prompt.' });
    }

    const targetPlan = plan && ['PLUS', 'MAX'].includes(String(plan).toUpperCase())
      ? String(plan).toUpperCase()
      : (['PLUS', 'MAX'].includes(String(sub.planName || '').toUpperCase()) ? String(sub.planName).toUpperCase() : 'MAX');

    // Optionally save/update custom monthly rate on the subscription before prompting
    if (saveAgreedRate && finalAmount > 0) {
      const monthlyRate = daysNum >= 360
        ? Math.round(finalAmount / 12)
        : daysNum >= 175
          ? Math.round(finalAmount / 6)
          : finalAmount;
      await db.query(
        `UPDATE subscription SET customMonthlyPrice = ?, billingNote = COALESCE(?, billingNote), updatedAt = NOW() WHERE tenantId = ?`,
        [monthlyRate, billingNote ? String(billingNote).trim().slice(0, 255) : null, id]
      );
    }

    const reference = `SUB${id.slice(-4).toUpperCase()}${Date.now().toString().slice(-5)}`;
    const businessName = tenantRows[0]?.businessName || provRows[0]?.businessName || 'Business';

    const pushRes = await dispatchSubscriptionStkPush({
      tenantId: id,
      phone: targetPhone,
      amount: finalAmount,
      plan: targetPlan,
      reference,
      meta: { daysToReward: daysNum, initiatedByAdmin: req.user?.userId || 'admin' },
      customerName: ownerRows[0]?.name || businessName,
      initiatorName: req.user?.name || 'hlynk Admin'
    });

    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt)
      VALUES (?, ?, ?, 'STK Prompt Sent', 'Billing', ?, NOW())
    `, [ulid(), id, req.user?.userId || 'system', `Sent M-Pesa STK prompt of KES ${pushRes.amount} to ${pushRes.phone} for ${targetPlan} (+${daysNum} days)`]);

    return res.json({
      success: true,
      message: `M-Pesa STK prompt for KES ${pushRes.amount.toLocaleString()} sent to ${pushRes.phone}`,
      data: {
        ...pushRes,
        plan: targetPlan,
        daysToReward: daysNum,
        businessName
      }
    });
  } catch (err) {
    console.error('[ADMIN-STK-PROMPT] Error:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Failed to send STK prompt' });
  }
};

export const verifyAdminSubscriptionPayment = async (req, res) => {
  const { paymentId } = req.params;

  try {
    const [payments] = await db.query(
      `SELECT * FROM payment WHERE id = ? AND transactionType = 'SUBSCRIPTION' LIMIT 1`,
      [paymentId]
    );
    if (payments.length === 0) {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }

    const data = await resolveStkPaymentVerification(payments[0]);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || 'Verification failed' });
  }
};

export const deleteTenant = async (req, res) => {
  const tenantId = req.params.id;
  const connection = await db.getConnection();

  try {
    const [tRows] = await connection.query(`SELECT businessName FROM tenant WHERE id = ?`, [tenantId]);
    const bName = tRows[0]?.businessName || 'Business';
    const [affectedUsers] = await connection.query(
      `SELECT name, email FROM user WHERE tenantId = ? AND role != 'SUPER_ADMIN' AND email IS NOT NULL AND email != ''`,
      [tenantId]
    ).catch(() => [[]]);

    await connection.query('SET FOREIGN_KEY_CHECKS = 0');
    await connection.beginTransaction();

    // 1. Delete sale items linked to sales of this tenant
    await connection.query(`
      DELETE FROM saleitem 
      WHERE saleId IN (SELECT id FROM sale WHERE tenantId = ?)
    `, [tenantId]).catch(() => {});

    // 2. Cascade purge across all tenant-linked tables
    const tenantTables = [
      'sale',
      'receipt',
      'product',
      'service',
      'resource',
      'operation',
      'event',
      'expense',
      'customer',
      'payment',
      'payout',
      'partnercommission',
      'subscription',
      'provider',
      'push_subscriptions',
      'aireport',
      'b2clog',
      'kcblog',
      'mpesalog',
      'platformreview',
      'systemevent',
      'systemnotification',
      'notification',
      'activitylog'
    ];

    for (const table of tenantTables) {
      await connection.query(`DELETE FROM \`${table}\` WHERE tenantId = ?`, [tenantId]).catch(() => {});
    }

    // Clean up notifications where relatedTenantId matches
    await connection.query(`DELETE FROM notification WHERE relatedTenantId = ?`, [tenantId]).catch(() => {});

    // Clean up sessions for users of this tenant
    await connection.query(`
      DELETE FROM session 
      WHERE userId IN (SELECT id FROM user WHERE tenantId = ?)
    `, [tenantId]).catch(() => {});

    // Clean up users of this tenant (except super admin)
    await connection.query(`
      DELETE FROM user 
      WHERE tenantId = ? AND role != 'SUPER_ADMIN'
    `, [tenantId]).catch(() => {});

    // Finally delete tenant record
    await connection.query(`DELETE FROM tenant WHERE id = ?`, [tenantId]);

    await connection.commit();
    await connection.query('SET FOREIGN_KEY_CHECKS = 1');
    connection.release();

    for (const u of (affectedUsers || [])) {
      sendAccountDeletedEmail({
        email: u.email,
        name: u.name,
        businessName: bName,
        deletedBy: 'admin'
      }).catch((e) => console.error('⚠️  Farewell email failed (admin deleteTenant):', e?.message || e));
    }

    // Log deletion into activitylog with tenantId = 'SYSTEM'
    try {
      await db.query(`
        INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
        VALUES (?, 'SYSTEM', ?, 'Tenant Permanently Deleted', 'Danger', ?, NOW())
      `, [ulid(), req.user?.userId || 'SYSTEM', `Tenant '${bName}' (${tenantId}) and all associated records permanently purged by Admin.`]);

      await createAdminNotification({
        title: '🔴 Business Account Deleted',
        message: `'${bName}' was completely removed from the platform by Admin.`,
        type: 'danger',
        data: { url: '/admin/tenants' }
      });
    } catch (e) {}

    return res.json({ success: true, message: `Business '${bName}' and all associated records completely deleted.` });
  } catch (err) {
    await connection.rollback().catch(() => {});
    await connection.query('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
    connection.release();
    console.error('❌ DELETE TENANT ERROR:', err);
    return res.status(500).json({ success: false, message: 'Failed to completely delete tenant: ' + err.message });
  }
};

export const updateTenant = async (req, res) => {
  const { businessName, slug, appliedReferralCode } = req.body;
  try {
    let referredByIdUpdate = '';
    const queryParams = [businessName, slug];

    if (appliedReferralCode !== undefined) {
      if (!appliedReferralCode) {
        referredByIdUpdate = `, referredById = NULL`;
      } else {
        const cleanCode = appliedReferralCode.trim().toUpperCase();
        const [refRows] = await db.query(
          `SELECT u.id as ownerId, t.id as ownerTenantId FROM tenant t JOIN user u ON u.tenantId = t.id WHERE t.referralCode = ? ORDER BY u.createdAt ASC LIMIT 1`,
          [cleanCode]
        );
        if (refRows.length > 0) {
          if (refRows[0].ownerTenantId === id) {
            return res.status(400).json({ success: false, message: 'A business cannot refer itself.' });
          }
          referredByIdUpdate = `, referredById = ?`;
          queryParams.push(refRows[0].ownerId);
        } else {
          return res.status(400).json({ success: false, message: `Invalid referral code '${cleanCode}' provided` });
        }
      }
    }

    queryParams.push(req.params.id);

    await db.query(`UPDATE tenant SET businessName = ?, slug = ?, updatedAt = NOW()${referredByIdUpdate} WHERE id = ?`, queryParams);
    await db.query(`UPDATE provider SET businessName = ?, updatedAt = NOW() WHERE tenantId = ?`, [businessName, req.params.id]);
    // Log Action
    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
      VALUES (?, ?, ?, 'Tenant Updated', 'Management', ?, NOW())
    `, [ulid(), req.params.id, req.user.userId, `Updated tenant: ${businessName} (${slug})`]);

    return res.json({ success: true, message: 'Tenant updated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update tenant' });
  }
};

export const getActivityLogs = async (req, res) => {
  const { page = 1, limit = 25, search = '', category = '' } = req.query;
  const parsedLimit = Math.min(100, Math.max(1, Number(limit) || 25));
  const offset = (Number(page) - 1) * parsedLimit;

  try {
    let q = `
      SELECT 
        a.*, 
        ANY_VALUE(u.name) as userName, 
        ANY_VALUE(u.email) as userEmail, 
        ANY_VALUE(u.photoUrl) as photoUrl, 
        ANY_VALUE(t.businessName) as businessName 
      FROM activitylog a
      LEFT JOIN user u ON u.id = a.userId OR a.details LIKE CONCAT('%', u.email, '%')
      LEFT JOIN tenant t ON t.id = a.tenantId
      WHERE 1=1
    `;
    const params = [];

    if (search) {
      q += ` AND (a.action LIKE ? OR a.details LIKE ? OR a.logName LIKE ? OR u.name LIKE ? OR t.businessName LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    if (category) {
      q += ` AND (a.action LIKE ? OR a.logName LIKE ?)`;
      params.push(`%${category}%`, `%${category}%`);
    }

    // Since LEFT JOIN with LIKE might return duplicates, use GROUP BY a.id to prevent duplicates
    q += ` GROUP BY a.id ORDER BY a.createdAt DESC LIMIT ? OFFSET ?`;
    params.push(parsedLimit, offset);

    const [items] = await db.query(q, params);

    // Count
    let cQ = `
      SELECT COUNT(DISTINCT a.id) as total 
      FROM activitylog a
      LEFT JOIN user u ON u.id = a.userId OR a.details LIKE CONCAT('%', u.email, '%')
      LEFT JOIN tenant t ON t.id = a.tenantId
      WHERE 1=1
    `;
    const cParams = [];
    if (search) {
      cQ += ` AND (a.action LIKE ? OR a.details LIKE ? OR a.logName LIKE ? OR u.name LIKE ? OR t.businessName LIKE ?)`;
      cParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (category) {
      cQ += ` AND (a.action LIKE ? OR a.logName LIKE ?)`;
      cParams.push(`%${category}%`, `%${category}%`);
    }
    const [counts] = await db.query(cQ, cParams);
    const total = counts[0]?.total || 0;

    // Transform
    const formatted = items.map(log => ({
      ...log,
      user: {
        name: log.userName || (log.logName && log.logName !== 'SYSTEM' ? log.logName : null),
        email: log.userEmail,
        photoUrl: log.photoUrl
      },
      tenant: {
        businessName: log.businessName
      }
    }));

    return res.json({
      success: true,
      data: {
        items: formatted,
        pagination: { total, pages: Math.ceil(total / parsedLimit), page: Number(page), limit: parsedLimit }
      }
    });
  } catch (err) {
    console.error('getActivityLogs Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch global activity logs' });
  }
};

export const resolveAllTickets = async (req, res) => {
  try {
    // Dummy function since tickets aren't implemented in the backend yet
    return res.json({ success: true, message: 'Tickets resolved' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to resolve tickets' });
  }
};

export const getSettings = async (req, res) => {
  try {
    const [settings] = await db.query(`SELECT * FROM systemsetting`);
    return res.json({ success: true, data: settings });
  } catch (err) {
    const defaultSettings = [
      { key: 'APP_NAME', value: 'hlynk' },
      { key: 'SUPPORT_EMAIL', value: 'info@hlynk.co.ke' },
      { key: 'DEFAULT_CURRENCY', value: 'KES - Kenya Shilling' },
      { key: 'TIMEZONE', value: 'Africa/Nairobi (UTC+3)' },
      { key: 'ENFORCE_2FA', value: 'false' },
      { key: 'INTRUSION_DETECT', value: 'true' },
      { key: 'SESSION_PERSISTENCE', value: 'false' },
    ];
    return res.json({ success: true, data: defaultSettings });
  }
};

export const updateSettings = async (req, res) => {
  try {
    let settings = req.body;

    // Handle both legacy array format [{key, value}] and modern flat object format
    if (Array.isArray(settings)) {
      const flat = {};
      settings.forEach(item => {
        if (item.key) flat[item.key] = item.value;
      });
      settings = flat;
    } else if (settings.settings && Array.isArray(settings.settings)) {
      // Handle { settings: [...] } wrapper
      const flat = {};
      settings.settings.forEach(item => {
        if (item.key) flat[item.key] = item.value;
      });
      settings = flat;
    }

    // Sanitize: only allow valid columns to avoid "Unknown column '0'" error
    const validKeys = [
      'maintenanceMode',
      'allowNewProviders',
      'platformFeePercentage',
      'supportEmail'
    ];
    const sanitized = {};
    validKeys.forEach(k => {
      if (settings[k] !== undefined) {
        // Convert 'true'/'false' strings to boolean for numbers if necessary
        if (k === 'maintenanceMode' || k === 'allowNewProviders') {
          sanitized[k] = settings[k] === 'true' || settings[k] === true ? 1 : 0;
        } else {
          sanitized[k] = settings[k];
        }
      }
    });

    if (Object.keys(sanitized).length === 0) {
      return res.status(400).json({ success: false, message: 'No valid setting fields provided' });
    }

    // Auto-create table if missing
    await db.query(`
      CREATE TABLE IF NOT EXISTS systemsettings (
        id INT AUTO_INCREMENT PRIMARY KEY,
        maintenanceMode TINYINT(1) DEFAULT 0,
        allowNewProviders TINYINT(1) DEFAULT 1,
        platformFeePercentage DECIMAL(5,2) DEFAULT 5.00,
        supportEmail VARCHAR(255),
        updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    const [existing] = await db.query(`SELECT id FROM systemsettings LIMIT 1`);
    if (existing.length > 0) {
      await db.query(`UPDATE systemsettings SET ? WHERE id = ?`, [sanitized, existing[0].id]);
    } else {
      await db.query(`INSERT INTO systemsettings SET ?`, [sanitized]);
    }

    return res.json({ success: true, message: 'Settings updated successfully' });
  } catch (err) {
    console.error('SETTING_UPDATE_ERR:', err);
    return res.status(500).json({ success: false, message: 'Failed to update settings: ' + err.message });
  }
};



export const getSchedules = async (req, res) => {
  return res.json({ success: true, data: [] });
};

export const runReportQuery = async (req, res) => {
  const { table, columns } = req.body;
  try {
    // 'user' excluded — never expose password hashes or auth fields via this endpoint
    const allowedTables = ['tenant', 'sale', 'subscription', 'payment', 'activitylog', 'notification', 'customer', 'product'];
    if (!allowedTables.includes(table)) return res.status(400).json({ success: false, message: 'Invalid table' });

    // Block sensitive auth/credential columns from all tables
    const BLOCKED_COLUMNS = ['password', 'googleId', 'token', 'refreshToken', 'secret', 'apiKey', 'hash'];
    const validColumns = columns.filter(c =>
      /^[a-zA-Z0-9_]+$/.test(c) && !BLOCKED_COLUMNS.includes(c.toLowerCase())
    );
    if (validColumns.length === 0) return res.status(400).json({ success: false, message: 'Invalid or blocked columns' });

    const q = `SELECT ${validColumns.join(', ')} FROM ${table} LIMIT 500`;
    const [rows] = await db.query(q);
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[REPORT-QUERY]', err);
    return res.status(500).json({ success: false, message: 'Failed to run query.' });
  }
};
export const getGlobalTransactions = async (req, res) => {
  const { page = 1, limit = 10, status, type, method, search } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  try {
    let whereQuery = 'WHERE 1=1';
    const params = [];

    if (status !== undefined && status !== '') {
      whereQuery += ' AND p.status = ?';
      params.push(status);
    }
    if (type) {
      whereQuery += ' AND p.transactionType = ?';
      params.push(type);
    }
    if (method) {
      if (method === 'MPESA') whereQuery += ' AND p.mpesaRequestId IS NOT NULL';
      else if (method === 'CASH') whereQuery += ' AND p.mpesaRequestId IS NULL';
    }
    if (search) {
      whereQuery += ' AND (t.businessName LIKE ? OR p.reference LIKE ? OR p.mpesaRequestId LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    const [transactions] = await db.query(`
      SELECT p.*, t.businessName, t.slug,
             (SELECT resultCode FROM mpesalog WHERE checkoutRequestId = p.mpesaRequestId AND type = 1 LIMIT 1) as mpesaResultCode,
             (SELECT phone FROM mpesalog WHERE checkoutRequestId = p.mpesaRequestId LIMIT 1) as phone
      FROM payment p
      LEFT JOIN tenant t ON p.tenantId = t.id
      ${whereQuery}
      ORDER BY p.createdAt DESC
      LIMIT ? OFFSET ?
    `, [...params, Number(limit), offset]);

    const [countRes] = await db.query(`
      SELECT COUNT(*) as total FROM payment p 
      LEFT JOIN tenant t ON p.tenantId = t.id 
      ${whereQuery}
    `, params);

    const total = Number(countRes[0].total);

    return res.json({
      success: true,
      data: {
        items: transactions,
        pagination: {
          total,
          pages: Math.ceil(total / Number(limit)),
          page: Number(page),
          limit: Number(limit)
        }
      }
    });
  } catch (err) {
    console.error('[ADMIN-TX] Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch transactions' });
  }
};

export const getTransactionDetails = async (req, res) => {
  const { id } = req.params;
  try {
    const [payments] = await db.query(`
      SELECT p.*, t.businessName as tenantName, t.slug as tenantSlug
      FROM payment p
      LEFT JOIN tenant t ON p.tenantId = t.id
      WHERE p.id = ?
    `, [id]);

    if (payments.length === 0) return res.status(404).json({ success: false, message: 'Transaction not found' });

    const payment = payments[0];

    // Fetch related Mpesa logs if it's an MPESA transaction
    if (payment.mpesaRequestId) {
      const [logs] = await db.query(`
        SELECT * FROM mpesalog 
        WHERE checkoutRequestId = ? 
        ORDER BY createdAt ASC
      `, [payment.mpesaRequestId]);
      payment.mpesaLogs = logs;
    }

    // Fetch related context (Sale or Subscription)
    if (payment.transactionType === 'SALE') {
      const [sales] = await db.query(`SELECT * FROM sale WHERE id = ?`, [payment.reference]);
      if (sales.length > 0) payment.context = { type: 'SALE', data: sales[0] };
    } else if (payment.transactionType === 'SUBSCRIPTION') {
      const [subs] = await db.query(`SELECT * FROM subscription WHERE id = ?`, [payment.reference]);
      if (subs.length > 0) payment.context = { type: 'SUBSCRIPTION', data: subs[0] };
    }

    return res.json({ success: true, data: payment });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch transaction details' });
  }
};

export const listPlatformReviews = async (req, res) => {
  const { page = 1, limit = 10, status } = req.query;
  const offset = (Number(page) - 1) * Number(limit);
  try {
    let q = `SELECT * FROM platformreview WHERE 1=1`;
    const params = [];
    if (status !== undefined && status !== '') {
      q += ` AND status = ?`;
      params.push(Number(status));
    }
    q += ` ORDER BY createdAt DESC LIMIT ? OFFSET ?`;
    params.push(Number(limit), offset);

    const [reviews] = await db.query(q, params);
    const [countRes] = await db.query(`SELECT COUNT(*) as total FROM platformreview WHERE 1=1 ${status !== undefined && status !== '' ? 'AND status = ?' : ''}`, status !== undefined && status !== '' ? [Number(status)] : []);

    return res.json({
      success: true,
      data: {
        items: reviews,
        pagination: { total: countRes[0].total, pages: Math.ceil(countRes[0].total / Number(limit)), page: Number(page), limit: Number(limit) }
      }
    });
  } catch (err) {
    console.error('❌ LIST_REVIEWS_ERROR:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch reviews: ' + err.message });
  }
};


export const updatePlatformReviewStatus = async (req, res) => {
  const { id } = req.params;
  const { status } = req.body; // 1 = Approved, 2 = Rejected
  try {
    await db.query(`UPDATE platformreview SET status = ? WHERE id = ?`, [status, id]);
    return res.json({ success: true, message: `Review ${status === 1 ? 'approved' : 'rejected'} successfully` });
  } catch (err) {
    console.error('❌ UPDATE_REVIEW_ERROR:', err);
    return res.status(500).json({ success: false, message: 'Failed to update review status: ' + err.message });
  }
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

export const registerTenant = async (req, res) => {
  const { businessName, ownerName, phone, email, category, planName = 'LITE' } = req.body;

  const phoneCheck = validateKenyanPhone(phone);
  if (!phoneCheck.isValid) {
    return res.status(400).json({ success: false, message: phoneCheck.error || 'A valid 10-digit Kenyan phone number (07xx or 01xx) is required.' });
  }
  const normalizedPhone = phoneCheck.normalized;

  const connection = await db.getConnection();

  try {
    // 0. Check if phone already exists
    // const [existing] = await connection.query(`SELECT id FROM user WHERE phone = ? LIMIT 1`, [normalizedPhone]);
    // if (existing.length > 0) {
    //   return res.status(409).json({ success: false, message: 'This phone number is already registered' });
    // }

    await connection.beginTransaction();

    const tenantId = ulid();
    const userId = ulid();
    const slug = await uniqueSlug(businessName);
    const subId = ulid();

    // 1. Create tenant
    await connection.query(
      `INSERT INTO tenant (id, slug, businessName, isActive, createdAt, updatedAt) VALUES (?, ?, ?, 1, NOW(), NOW())`,
      [tenantId, slug, businessName]
    );

    // 2. Create user (Owner)
    await connection.query(
      `INSERT INTO user (id, tenantId, name, phone, email, role, passwordHash, isActive, createdAt, updatedAt) 
       VALUES (?, ?, ?, ?, ?, 'PROVIDER', 'ADMIN_CREATED', 1, NOW(), NOW())`,
      [userId, tenantId, ownerName, normalizedPhone, email]
    );

    // 3. Create provider record
    await connection.query(
      `INSERT INTO provider (id, tenantId, userId, businessName, phone, category, isActive, createdAt, updatedAt) 
       VALUES (?, ?, ?, ?, ?, ?, 1, NOW(), NOW())`,
      [ulid(), tenantId, userId, businessName, normalizedPhone, category || 'Other']
    );

    // 4. Initialize subscription (FORCE MAX for 14-day trial experience)
    const requestedPlan = 'MAX';
    const subStatus = 2; // 2 = TRIAL
    const trialEndQuery = 'DATE_ADD(NOW(), INTERVAL 14 DAY)';

    await connection.query(
      `INSERT INTO subscription (id, tenantId, planName, status, trialEndDate, createdAt, updatedAt) 
       VALUES (?, ?, ?, ?, ${trialEndQuery}, NOW(), NOW())`,
      [subId, tenantId, requestedPlan, subStatus]
    );

    await connection.commit();

    // Notify Super Admins of new registration (DB + Push)
    createAdminNotification({
      title: 'New Business Joined! 🚀',
      message: `${businessName} has registered. Plan: MAX (Trial)`,
      type: 'system',
      data: { url: '/admin/businesses' }
    }).catch(e => console.error('[PUSH] Admin registration alert failed:', e.message));

    return res.json({ success: true, message: 'Business and primary owner registered successfully', data: { tenantId, slug } });
  } catch (err) {
    await connection.rollback();
    console.error('REGISTER_TENANT_ERR:', err);
    return res.status(500).json({ success: false, message: 'Registration failed: ' + err.message });
  } finally {
    connection.release();
  }
};

export const getReferralRegistry = async (req, res) => {
  try {
    // 1. All customer partners eligible to refer businesses (plus their referral code & payout account)
    const [partnerRows] = await db.query(`
      SELECT
        t.id as tenantId,
        t.businessName,
        t.referralCode,
        t.payoutAccount,
        ANY_VALUE(u.id) as userId,
        ANY_VALUE(u.name) as name,
        ANY_VALUE(u.phone) as phone,
        ANY_VALUE(u.email) as email
      FROM tenant t
      JOIN user u ON u.tenantId = t.id AND u.role = 'PROVIDER'
      WHERE t.isActive = 1
        AND t.id NOT IN (SELECT DISTINCT COALESCE(tenantId, '') FROM user WHERE role = 'SUPER_ADMIN')
      GROUP BY t.id, t.businessName, t.referralCode, t.payoutAccount
      ORDER BY t.businessName ASC
    `);

    // 2. All attributed businesses with paid totals & payout totals
    const [attrRows] = await db.query(`
      SELECT
        t.id as tenantId,
        t.businessName,
        t.slug,
        t.referredById,
        t.createdAt as joinedAt,
        s.planName,
        s.status as subStatus,
        s.endDate,
        s.trialEndDate,
        s.customMonthlyPrice,
        ANY_VALUE(u.name) as contactName,
        ANY_VALUE(u.phone) as contactPhone,
        ANY_VALUE(u.email) as contactEmail,
        ANY_VALUE(COALESCE(refU.id, refU2.id)) as resolvedReferrerUserId,
        ANY_VALUE(COALESCE(refT.id, refT2.id)) as resolvedReferrerTenantId,
        ANY_VALUE(COALESCE(refU.name, refU2.name)) as referrerName,
        ANY_VALUE(COALESCE(refU.phone, refU2.phone)) as referrerPhone,
        ANY_VALUE(COALESCE(refU.email, refU2.email)) as referrerEmail,
        ANY_VALUE(COALESCE(refT.businessName, refT2.businessName)) as referrerBusinessName,
        ANY_VALUE(COALESCE(refT.referralCode, refT2.referralCode)) as referrerCode,
        ANY_VALUE(COALESCE(refT.payoutAccount, refT2.payoutAccount, refU.phone, refU2.phone)) as referrerPayoutPhone,
        (
          SELECT COALESCE(SUM(pay.amount), 0)
          FROM payment pay
          WHERE pay.tenantId = t.id AND pay.transactionType = 'SUBSCRIPTION' AND pay.status = 0
        ) as totalClientPaid,
        (
          SELECT COALESCE(SUM(po.amount), 0)
          FROM payout po
          WHERE po.tenantId = t.id AND po.type = 'REFERRAL'
        ) as totalReferrerPayouts,
        (
          SELECT COALESCE(SUM(po.amount), 0)
          FROM payout po
          WHERE po.tenantId = t.id AND po.type = 'REFERRAL' AND po.status IN ('PENDING', 'FAILED')
        ) as pendingReferrerPayout,
        (
          SELECT COALESCE(SUM(po.amount), 0)
          FROM payout po
          WHERE po.tenantId = t.id AND po.type = 'REFERRAL' AND po.status = 'PAID'
        ) as settledReferrerPayout
      FROM tenant t
      LEFT JOIN subscription s ON s.tenantId = t.id
      LEFT JOIN user u ON u.tenantId = t.id AND u.role = 'PROVIDER'
      LEFT JOIN user refU ON t.referredById = refU.id
      LEFT JOIN tenant refT ON refU.tenantId = refT.id
      LEFT JOIN tenant refT2 ON t.referredById = refT2.id
      LEFT JOIN user refU2 ON refT2.id = refU2.tenantId AND refU2.role = 'PROVIDER'
      WHERE t.referredById IS NOT NULL AND t.referredById != ''
      GROUP BY t.id, t.businessName, t.slug, t.referredById, t.createdAt, s.planName, s.status, s.endDate, s.trialEndDate, s.customMonthlyPrice
      ORDER BY t.createdAt DESC
    `);

    const attributions = attrRows.map((a) => {
      const totalPaid = Number(a.totalClientPaid || 0);
      const { referrerShare: total25FromPaid, hlynkShare: total75Retained } = calculateReferrerSplit(totalPaid);
      const loggedCommission = Number(a.totalReferrerPayouts || 0);
      const monthlyRate = a.customMonthlyPrice != null ? Number(a.customMonthlyPrice) : null;
      const monthlySplit = monthlyRate ? calculateReferrerSplit(monthlyRate) : null;
      const subStatusLabel = a.subStatus === 0 ? 'ACTIVE' : a.subStatus === 2 ? 'TRIAL' : 'EXPIRED';

      const pendingPayout = Number(a.pendingReferrerPayout || 0);
      const settledPayout = Number(a.settledReferrerPayout || 0);
      const payoutStatus = pendingPayout > 0 ? 'PENDING' : settledPayout > 0 ? 'SETTLED' : 'NONE';

      return {
        tenantId: a.tenantId,
        businessName: a.businessName,
        slug: a.slug,
        contactName: a.contactName,
        contactPhone: a.contactPhone,
        contactEmail: a.contactEmail,
        joinedAt: a.joinedAt,
        planName: a.planName,
        planLabel: getPlanDisplayName(a.planName),
        status: subStatusLabel,
        customMonthlyPrice: monthlyRate,
        monthlyReferrerCut: monthlySplit ? monthlySplit.referrerShare : null,
        monthlyHlynkShare: monthlySplit ? monthlySplit.hlynkShare : null,
        totalPaid,
        totalReferrerCut: loggedCommission > 0 ? loggedCommission : total25FromPaid,
        totalHlynkShare: total75Retained,
        pendingPayout,
        settledPayout,
        payoutStatus,
        referredById: a.referredById,
        referrer: {
          userId: a.resolvedReferrerUserId,
          tenantId: a.resolvedReferrerTenantId,
          name: a.referrerName || a.referrerBusinessName || 'Referrer',
          businessName: a.referrerBusinessName || null,
          phone: a.referrerPayoutPhone || a.referrerPhone || null,
          email: a.referrerEmail || null,
          code: a.referrerCode || null,
        }
      };
    });

    // Aggregate per partner
    const partnerMap = new Map();
    for (const p of partnerRows) {
      partnerMap.set(p.tenantId, {
        userId: p.userId,
        tenantId: p.tenantId,
        name: p.name,
        businessName: p.businessName,
        phone: p.payoutAccount || p.phone,
        email: p.email,
        referralCode: p.referralCode,
        referredCount: 0,
        activeClientsCount: 0,
        totalClientPaid: 0,
        totalReferrerCut: 0,
        totalHlynkShare: 0,
        pendingPayout: 0,
        settledPayout: 0,
      });
    }

    for (const attr of attributions) {
      const key = attr.referrer.tenantId;
      if (!key || !partnerMap.has(key)) continue;
      const entry = partnerMap.get(key);
      entry.referredCount += 1;
      if (attr.status === 'ACTIVE') entry.activeClientsCount += 1;
      entry.totalClientPaid += attr.totalPaid;
      entry.totalReferrerCut += attr.totalReferrerCut;
      entry.totalHlynkShare += attr.totalHlynkShare;
      entry.pendingPayout += attr.pendingPayout;
      entry.settledPayout += attr.settledPayout;
    }

    const partners = Array.from(partnerMap.values())
      .map((p) => ({
        ...p,
        payoutStatus: p.pendingPayout > 0 ? 'PENDING' : p.settledPayout > 0 ? 'SETTLED' : 'NONE',
      }))
      .sort(
        (a, b) => b.totalReferrerCut - a.totalReferrerCut || b.referredCount - a.referredCount
      );

    const summary = attributions.reduce(
      (acc, a) => {
        acc.totalAttributedClients += 1;
        acc.totalClientPaid += a.totalPaid;
        acc.totalHlynk75 += a.totalHlynkShare;
        acc.totalReferrer25 += a.totalReferrerCut;
        acc.totalPendingPayout += a.pendingPayout;
        acc.totalSettledPayout += a.settledPayout;
        return acc;
      },
      {
        totalAttributedClients: 0,
        activeReferrersCount: partners.filter((p) => p.referredCount > 0).length,
        totalClientPaid: 0,
        totalHlynk75: 0,
        totalReferrer25: 0,
        totalPendingPayout: 0,
        totalSettledPayout: 0,
        referrerRate: REFERRER_SHARE_RATE,
        hlynkRate: HLYNK_SHARE_RATE,
      }
    );

    return res.json({
      success: true,
      data: { summary, partners, attributions }
    });
  } catch (err) {
    console.error('[REFERRAL-REGISTRY] Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load referral registry' });
  }
};

export const getPayouts = async (req, res) => {
  try {
    const PLATFORM_SHARE_RATE = 0.15;

    // 1. Fetch ACTUAL Payout Records (Already batched or triggered)
    // Using GROUP BY p.id to avoid duplicates if multiple users have the PROVIDER role
    const [rawPayoutRecords] = await db.query(`
      SELECT 
        p.*,
        t.businessName as subscriberBusinessName,
        ANY_VALUE(u.name) as subscriberContactName,
        ANY_VALUE(u.phone) as subscriberPhone,
        ANY_VALUE(u.email) as subscriberEmail,
        ANY_VALUE(COALESCE(refU.name, refU2.name)) as referrerName,
        ANY_VALUE(COALESCE(refU.phone, refU2.phone)) as referrerPhone,
        ANY_VALUE(COALESCE(refU.email, refU2.email)) as referrerEmail,
        ANY_VALUE(COALESCE(refT.businessName, refT2.businessName)) as referrerBusinessName,
        ANY_VALUE(COALESCE(refT.payoutAccount, refT2.payoutAccount, refU.phone, refU2.phone)) as referrerPayoutPhone,
        ANY_VALUE(COALESCE(refT.payoutMethod, refT2.payoutMethod, 'MPESA')) as referrerPayoutMethod,
        ANY_VALUE(COALESCE(refT.referralCode, refT2.referralCode)) as referrerCode,
        t.businessName,
        ANY_VALUE(u.phone) as tenantPhone,
        t.payoutAccount,
        ANY_VALUE(pay.amount) as clientPaidAmount,
        ANY_VALUE(pay.plan) as paidPlan,
        ANY_VALUE(pay.mpesaReceipt) as paymentReceipt
      FROM payout p
      JOIN tenant t ON p.tenantId = t.id
      LEFT JOIN user u ON t.id = u.tenantId AND u.role = 'PROVIDER'
      LEFT JOIN payment pay ON pay.id = p.sourceId
      LEFT JOIN user refU ON COALESCE(p.refereeId, t.referredById) = refU.id
      LEFT JOIN tenant refT ON refU.tenantId = refT.id
      LEFT JOIN tenant refT2 ON COALESCE(p.refereeId, t.referredById) = refT2.id
      LEFT JOIN user refU2 ON refT2.id = refU2.tenantId AND refU2.role = 'PROVIDER'
      GROUP BY p.id
      ORDER BY FIELD(p.status, 'PENDING', 'FAILED', 'PROCESSING', 'PAID'), p.createdAt DESC
    `);

    const payoutRecords = rawPayoutRecords.map((p) => {
      // Strip any raw UUID / ULID from message (e.g. (01M6DX...) or (a7b8c...))
      const cleanMessage = (p.message || '')
        .replace(/\([0-9A-Za-z-]{20,}\)/g, p.subscriberBusinessName ? `(${p.subscriberBusinessName})` : '')
        .trim();

      // For REFERRAL: only use the referrer's own phone — never fall back to subscriber's account
      const destinationPhone = p.type === 'REFERRAL'
        ? (p.referrerPayoutPhone || p.referrerPhone || null)
        : (p.payoutAccount || p.tenantPhone || null);

      const recipientName = p.type === 'REFERRAL'
        ? (p.referrerName || p.referrerBusinessName || 'Referrer')
        : (p.businessName || 'Vendor');

      const clientPaidAmount = p.clientPaidAmount != null ? Number(p.clientPaidAmount) : null;
      const split = clientPaidAmount != null ? calculateReferrerSplit(clientPaidAmount) : null;

      return {
        ...p,
        message: cleanMessage,
        destinationPhone,
        recipientName,
        clientPaidAmount,
        hlynkShareAmount: split ? split.hlynkShare : null
      };
    });

    // 2. Fetch ACCRUED (Unbatched) Volume for Rented Paybill
    // Uses UNION to catch:
    //   a) Payments already correctly flagged isRented = 1
    //   b) Payments where mpesalog confirms system paybill was used (historical bug guard)
    const [accruedPayments] = await db.query(`
      SELECT p.tenantId, t.businessName, p.amount, p.createdAt, s.trialEndDate
      FROM payment p
      JOIN tenant t ON p.tenantId = t.id
      LEFT JOIN subscription s ON s.tenantId = t.id
      WHERE p.payoutStatus = 0 AND p.status = 0 AND (
        p.isRented = 1
        OR EXISTS (
          SELECT 1 FROM mpesalog ml 
          WHERE ml.checkoutRequestId = p.mpesaRequestId 
          AND ml.type = 0 
          AND ml.isRented = 1
        )
      )
    `);

    // Group accrued by tenant
    const accruedGrouped = accruedPayments.reduce((acc, p) => {
      if (!acc[p.tenantId]) {
        acc[p.tenantId] = {
          tenantId: p.tenantId,
          businessName: p.businessName,
          totalGross: 0,
          platformShare: 0,
          transactionCount: 0,
          oldestTransaction: p.createdAt
        };
      }
      const g = acc[p.tenantId];
      const trialEnd = p.trialEndDate ? new Date(p.trialEndDate) : null;
      const rate = (trialEnd && new Date(p.createdAt) <= trialEnd) ? 0 : PLATFORM_SHARE_RATE;

      const amount = Number(p.amount);
      g.totalGross += amount;
      g.platformShare += amount * rate;
      g.transactionCount++;
      return acc;
    }, {});

    const pendingAccrued = Object.values(accruedGrouped).map(g => ({
      ...g,
      netSettlement: g.totalGross - g.platformShare
    }));

    // Summary stats
    const totalPendingPayouts = payoutRecords
      .filter((p) => p.status === 'PENDING' || p.status === 'FAILED')
      .reduce((sum, p) => sum + Number(p.amount), 0);
    const totalSettledPayouts = payoutRecords
      .filter((p) => p.status === 'PAID')
      .reduce((sum, p) => sum + Number(p.amount), 0);
    const pendingCount = payoutRecords.filter((p) => p.status === 'PENDING' || p.status === 'FAILED').length;
    const settledCount = payoutRecords.filter((p) => p.status === 'PAID').length;
    const totalAccruedNet = pendingAccrued.reduce((sum, g) => sum + g.netSettlement, 0);

    return res.json({
      success: true,
      data: {
        payouts: payoutRecords,
        accrued: pendingAccrued,
        summary: {
          totalDue: totalPendingPayouts,
          totalSettled: totalSettledPayouts,
          pendingCount,
          settledCount,
          totalAccrued: totalAccruedNet,
          shareRate: PLATFORM_SHARE_RATE
        }
      }
    });
  } catch (err) {
    console.error('[ADMIN-PAYOUTS] Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch pending payouts' });
  }
};

export const markPayoutPaid = async (req, res) => {
  const { tenantId } = req.params;
  const { payoutId, disburse = false } = req.body;
  const adminId = req.user.userId;

  try {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      let payoutAmount = 0;
      let payoutPhone = '';
      let payoutType = '';

      if (payoutId) {
        // Mark specific payout as PAID (resolves referrer for REFERRAL payouts)
        const [pRows] = await connection.query(`
          SELECT 
            p.*,
            t.businessName as subscriberBusinessName,
            ANY_VALUE(u.phone) as subscriberPhone,
            ANY_VALUE(COALESCE(refT.payoutAccount, refT2.payoutAccount, refU.phone, refU2.phone)) as referrerPayoutPhone,
            ANY_VALUE(COALESCE(refU.name, refU2.name)) as referrerName,
            ANY_VALUE(COALESCE(refT.businessName, refT2.businessName)) as referrerBusinessName,
            t.payoutAccount, 
            ANY_VALUE(u.phone) as tenantPhone 
          FROM payout p 
          JOIN tenant t ON p.tenantId = t.id 
          LEFT JOIN user u ON t.id = u.tenantId AND u.role = 'PROVIDER'
          LEFT JOIN user refU ON COALESCE(p.refereeId, t.referredById) = refU.id
          LEFT JOIN tenant refT ON refU.tenantId = refT.id
          LEFT JOIN tenant refT2 ON COALESCE(p.refereeId, t.referredById) = refT2.id
          LEFT JOIN user refU2 ON refT2.id = refU2.tenantId AND refU2.role = 'PROVIDER'
          WHERE p.id = ?
          GROUP BY p.id
        `, [payoutId]);

        if (pRows.length === 0) throw new Error('Payout record not found');
        const payout = pRows[0];
        payoutAmount = payout.amount;
        payoutType = payout.type;
        // For REFERRAL: always send to the referrer — never the subscriber's account
        payoutPhone = payout.type === 'REFERRAL'
          ? (payout.referrerPayoutPhone || null)
          : (payout.payoutAccount || payout.tenantPhone || null);

        if (disburse) {
          // Trigger automated disburse via M-Pesa B2C
          // This will send money from our paybill to the vendor/referee
          const result = await initiateB2C({
            amount: payoutAmount,
            phone: payoutPhone,
            payoutId: payoutId,
            tenantId: tenantId,
            remarks: `hlynk ${payoutType} Payout`
          });
          console.log(`[B2C-INITIATED] Payout ${payoutId} for ${payoutPhone}: ${result.ResponseDescription}`);
          // Mark as PROCESSING — the B2C callback will finalize to PAID or FAILED
          await connection.query(`UPDATE payout SET status = 'PROCESSING', updatedAt = NOW() WHERE id = ?`, [payoutId]);
        } else {
          // Manual mark as paid (no B2C disbursement)
          await connection.query(`UPDATE payout SET status = 'PAID', processedAt = NOW(), updatedAt = NOW() WHERE id = ?`, [payoutId]);
        }
      } else {
        // Legacy: Mark all pending rented payments as paid for this tenant
        const [result] = await connection.query(`
           UPDATE payment 
           SET payoutStatus = 1, updatedAt = NOW() 
           WHERE tenantId = ? AND payoutStatus = 0 AND status = 0 AND (
             isRented = 1 
             OR EXISTS (
               SELECT 1 FROM mpesalog ml 
               WHERE ml.checkoutRequestId = payment.mpesaRequestId 
               AND ml.type = 0 
               AND ml.isRented = 1
             )
           )
        `, [tenantId]);

        await connection.query(`
          INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
          VALUES (?, ?, ?, 'Payout Processed', 'Financial', ?, NOW())
        `, [ulid(), tenantId, adminId, `Marked ${result.affectedRows} transactions as paid/cleared.`]);
      }

      await connection.query(`
        INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
        VALUES (?, ?, ?, 'Payout Settled', 'Financials', ?, NOW())
      `, [ulid(), tenantId, adminId, `Marked payout ${payoutId || 'bulk'} as PAID${disburse ? ' and disbursed via M-Pesa' : ''}`]);

      await connection.commit();

      // Notify Super Admins of payout settlement (DB + Push)
      createAdminNotification({
        title: 'Payout Settled 💳',
        message: `${disburse ? 'Automated' : 'Manual'} payout of KES ${payoutAmount} processed for ${payoutPhone}.`,
        type: 'success',
        data: { url: '/admin/financials' }
      }).catch(e => console.error('[PUSH] Admin payout alert failed:', e.message));

      return res.json({ success: true, message: disburse ? `Successfully initiated disbursement and marked as paid.` : `Successfully marked payout as paid.` });
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }
  } catch (err) {
    console.error('[ADMIN-PAYOUTS] Error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to process payout' });
  }
};

export const updatePayoutStatus = async (req, res) => {
  const { payoutId } = req.params;
  const rawStatus = String(req.body?.status || '').toUpperCase();
  const adminId = req.user?.userId || 'system';

  if (!['PENDING', 'PAID', 'FAILED'].includes(rawStatus)) {
    return res.status(400).json({ success: false, message: 'Status must be PENDING, PAID, or FAILED' });
  }

  try {
    const [rows] = await db.query(`SELECT id, tenantId, amount, status FROM payout WHERE id = ? LIMIT 1`, [payoutId]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Payout record not found' });
    }

    const payout = rows[0];
    if (rawStatus === 'PAID') {
      await db.query(`UPDATE payout SET status = 'PAID', processedAt = NOW(), updatedAt = NOW() WHERE id = ?`, [payoutId]);
    } else {
      await db.query(`UPDATE payout SET status = ?, processedAt = NULL, updatedAt = NOW() WHERE id = ?`, [rawStatus, payoutId]);
    }

    await db.query(
      `INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) VALUES (?, ?, ?, 'Payout Status Updated', 'Financials', ?, NOW())`,
      [ulid(), payout.tenantId, adminId, `Changed payout ${payoutId} (KES ${Number(payout.amount).toLocaleString()}) from ${payout.status} to ${rawStatus}`]
    ).catch(() => {});

    return res.json({
      success: true,
      message: rawStatus === 'PAID' ? 'Payout marked as settled' : `Payout marked as ${rawStatus.toLowerCase()}`,
      data: { id: payoutId, status: rawStatus }
    });
  } catch (err) {
    console.error('[UPDATE-PAYOUT-STATUS] Error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to update payout status' });
  }
};

export const updateReferralPayoutStatus = async (req, res) => {
  const { tenantId } = req.params;
  const rawStatus = String(req.body?.status || '').toUpperCase();
  const scope = req.body?.scope === 'referrer' ? 'referrer' : 'referee';
  const adminId = req.user?.userId || 'system';

  if (!['PENDING', 'PAID'].includes(rawStatus)) {
    return res.status(400).json({ success: false, message: 'Status must be PENDING or PAID' });
  }

  try {
    let targetIds = [];
    if (scope === 'referrer') {
      const [userRows] = await db.query(
        `SELECT id FROM user WHERE tenantId = ?`,
        [tenantId]
      );
      const referrerKeys = [tenantId, ...userRows.map((u) => u.id)].filter(Boolean);
      const placeholders = referrerKeys.map(() => '?').join(',');
      const [payoutRows] = await db.query(
        `
          SELECT po.id
          FROM payout po
          JOIN tenant t ON t.id = po.tenantId
          WHERE po.type = 'REFERRAL'
            AND (po.refereeId IN (${placeholders}) OR t.referredById IN (${placeholders}))
        `,
        [...referrerKeys, ...referrerKeys]
      );
      targetIds = payoutRows.map((r) => r.id);
    } else {
      const [payoutRows] = await db.query(
        `SELECT id FROM payout WHERE tenantId = ? AND type = 'REFERRAL'`,
        [tenantId]
      );
      targetIds = payoutRows.map((r) => r.id);
    }

    if (targetIds.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No referral payout records found for this selection yet.'
      });
    }

    const idPlaceholders = targetIds.map(() => '?').join(',');
    if (rawStatus === 'PAID') {
      await db.query(
        `UPDATE payout SET status = 'PAID', processedAt = NOW(), updatedAt = NOW() WHERE id IN (${idPlaceholders})`,
        targetIds
      );
    } else {
      await db.query(
        `UPDATE payout SET status = 'PENDING', processedAt = NULL, updatedAt = NOW() WHERE id IN (${idPlaceholders})`,
        targetIds
      );
    }

    await db.query(
      `INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) VALUES (?, ?, ?, 'Referral Payout Status Updated', 'Financials', ?, NOW())`,
      [ulid(), tenantId, adminId, `Marked ${targetIds.length} referral payout(s) (${scope}) as ${rawStatus}`]
    ).catch(() => {});

    return res.json({
      success: true,
      message:
        rawStatus === 'PAID'
          ? `Marked ${targetIds.length} payout${targetIds.length === 1 ? '' : 's'} as settled`
          : `Reopened ${targetIds.length} payout${targetIds.length === 1 ? '' : 's'} as pending`,
      data: { updatedCount: targetIds.length, status: rawStatus }
    });
  } catch (err) {
    console.error('[UPDATE-REFERRAL-PAYOUT-STATUS] Error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to update referral payout status' });
  }
};

export const updateTenantPayoutAccount = async (req, res) => {
  const { id } = req.params;
  const { payoutMethod, payoutAccount } = req.body;

  try {
    await db.query(`UPDATE tenant SET payoutMethod = ?, payoutAccount = ?, updatedAt = NOW() WHERE id = ?`, [payoutMethod, payoutAccount, id]);

    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
      VALUES (?, ?, ?, 'Payout Info Updated', 'Management', ?, NOW())
    `, [ulid(), id, req.user.userId, `Set payout to ${payoutMethod} (${payoutAccount})`]);

    return res.json({ success: true, message: 'Payout account updated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update payout account' });
  }
};

export const listNewPayouts = async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT p.*, t.businessName, t.payoutMethod, t.payoutAccount
      FROM payout p
      JOIN tenant t ON p.tenantId = t.id
      ORDER BY p.createdAt DESC
    `);

    return res.json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to list payout records' });
  }
};

export const getVaultStats = async (req, res) => {
  try {
    // 1. Total Collections (Money in the paybill from success payments)
    const [collections] = await db.query(`SELECT SUM(amount) as total FROM payment WHERE status = 0`);

    // 2. Pending Liabilities
    const [pendingPayouts] = await db.query(`
      SELECT 
        SUM(CASE WHEN type = 'REFERRAL' THEN amount ELSE 0 END) as pendingReferral,
        SUM(CASE WHEN type = 'VENDOR_PAYOUT' THEN amount ELSE 0 END) as pendingVendor
      FROM payout WHERE status = 'PENDING'
    `);

    // 3. Settled/Paid 
    const [settledPayouts] = await db.query(`
      SELECT SUM(amount) as total FROM payout WHERE status = 'PAID'
    `);

    const totalIn = Number(collections[0].total || 0);
    const pRef = Number(pendingPayouts[0].pendingReferral || 0);
    const pVend = Number(pendingPayouts[0].pendingVendor || 0);
    const totalOut = Number(settledPayouts[0].total || 0);

    return res.json({
      success: true,
      data: {
        totalCollections: totalIn,
        pendingLiabilities: pRef + pVend,
        pendingReferral: pRef,
        pendingVendor: pVend,
        totalSettled: totalOut,
        vaultBalance: totalIn - totalOut, // How much SHOULD be in the buni account right now
        platformNetPotential: totalIn - (pRef + pVend + totalOut)
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch vault stats' });
  }
};


export const testB2C = async (req, res) => {
  const { phone, amount, remarks } = req.body;
  try {
    const result = await initiateB2C({
      amount: Number(amount),
      phone,
      remarks: remarks || 'hlynk Diagnostic Test',
      tenantId: null,
      payoutId: null
    });

    // Log the test action
    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
      VALUES (?, 'SYSTEM', ?, 'B2C Test Execution', 'System', ?, NOW())
    `, [ulid(), req.user.userId, `B2C Test: KES ${amount} to ${phone}. LogID: ${result.logId}. Response: ${result.ResponseDescription}`]);

    // Notify Super Admins of B2C test (DB + Push)
    createAdminNotification({
      title: 'B2C Test Executed 🧪',
      message: `KES ${amount} test disbursement to ${phone}. Host: hlynk Inc`,
      // message: `KES ${amount} test disbursement to ${phone}. Host: ${os.hostname()}`,
      type: 'system',
      data: { url: '/admin/system-performance' }
    }).catch(e => console.error('[PUSH] Admin B2C test alert failed:', e.message));

    return res.json({ success: true, message: 'B2C Initiation Successful', data: result });
  } catch (err) {
    console.error('[ADMIN-TEST-B2C] Error:', err);
    return res.status(500).json({ success: false, message: err.message || 'B2C Test Failed' });
  }
};

export const downloadDatabaseBackup = async (req, res) => {
  let dbConnection = null;
  try {
    dbConnection = await db.getConnection();

    // Get Database Name
    const [dbNameRow] = await dbConnection.query('SELECT DATABASE() as dbName');
    const dbName = dbNameRow[0]?.dbName || 'hlynk';

    // Get all tables
    const [tablesList] = await dbConnection.query("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
    const tableKey = tablesList[0] ? Object.keys(tablesList[0])[0] : null;

    if (!tableKey) {
      return res.status(404).json({ success: false, message: 'No tables found in database.' });
    }

    const tables = tablesList.map(t => t[tableKey]);

    const statements = [];
    statements.push("SET FOREIGN_KEY_CHECKS = 0;");
    statements.push(`CREATE DATABASE IF NOT EXISTS \`${dbName}\`;`);
    statements.push(`USE \`${dbName}\`;`);

    for (const table of tables) {
      // 1. Drop existing table
      statements.push(`DROP TABLE IF EXISTS \`${table}\`;`);

      // 2. Create table schema
      const [createRows] = await dbConnection.query(`SHOW CREATE TABLE \`${table}\``);
      const createSql = createRows[0]['Create Table'];
      statements.push(`${createSql};`);

      // 3. Keep only insertable (non-generated) columns
      const [cols] = await dbConnection.query(`SHOW COLUMNS FROM \`${table}\``);
      const insertableColumns = cols
        .filter(col => {
          const extra = col.Extra.toUpperCase();
          return !extra.includes('VIRTUAL') && !extra.includes('STORED');
        })
        .map(col => col.Field);

      if (insertableColumns.length === 0) continue;

      // 4. Fetch all rows
      const columnsSelector = insertableColumns.map(c => `\`${c}\``).join(', ');
      const [rows] = await dbConnection.query(`SELECT ${columnsSelector} FROM \`${table}\``);

      if (rows.length > 0) {
        const chunkSize = 200;
        for (let i = 0; i < rows.length; i += chunkSize) {
          const chunk = rows.slice(i, i + chunkSize);
          const valuesSql = chunk.map(row => {
            const values = insertableColumns.map(colName => {
              let val = row[colName];
              // Convert parsed JSON objects/arrays back to strings safely.
              // mysql2 auto-parses JSON columns; calling escape() on a JS array produces
              // comma-separated SQL strings ('a', 'b', 'c') rather than a JSON array string,
              // which corrupts the INSERT. Always serialize objects/arrays first.
              if (val !== null && typeof val === 'object' && !(val instanceof Date) && !(val instanceof Buffer)) {
                val = JSON.stringify(val);
              }
              return dbConnection.escape(val);
            }).join(', ');
            return `(${values})`;
          }).join(',\n');

          const escapedCols = insertableColumns.map(c => `\`${c}\``).join(', ');
          statements.push(`INSERT INTO \`${table}\` (${escapedCols}) VALUES \n${valuesSql};`);
        }
      }
    }

    statements.push("SET FOREIGN_KEY_CHECKS = 1;");

    const sqlContent = statements.join('\n-- STATEMENT_BOUNDARY --\n');

    // Format a human-readable local timestamp: YYYY-MM-DD_HH-MM-SS-AM/PM
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    let hours = d.getHours();
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    hours = hours ? hours : 12;
    const timeStampStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(hours)}-${pad(d.getMinutes())}-${pad(d.getSeconds())}-${ampm}`;

    // Set headers to download file
    res.setHeader('Content-Type', 'application/sql');
    res.setHeader('Content-Disposition', `attachment; filename="${dbName}_live_backup_${timeStampStr}.sql"`);
    return res.send(sqlContent);

  } catch (err) {
    console.error('❌ LIVE SQL BACKUP API FAILED:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate backup: ' + err.message });
  } finally {
    if (dbConnection) dbConnection.release();
  }
};

export const restoreDatabaseBackup = async (req, res) => {
  let restoreConn = null;
  try {
    if (!req.files || !req.files.sqlFile) {
      return res.status(400).json({ success: false, message: 'No backup file uploaded (.sql).' });
    }

    // Require a server-side passphrase to prevent accidental or malicious restores
    const { passphrase } = req.body;
    const RESTORE_PASSPHRASE = params.restore_passphrase;
    if (!RESTORE_PASSPHRASE || passphrase !== RESTORE_PASSPHRASE) {
      await db.query(`
        INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt)
        VALUES (?, 'SYSTEM', ?, 'Restore Rejected', 'Security', 'DB restore attempt with invalid passphrase', NOW())
      `, [ulid(), req.user.userId]);
      return res.status(403).json({ success: false, message: 'Invalid restore passphrase.' });
    }

    const file = req.files.sqlFile;
    let sqlString = file.data.toString('utf8');

    // Remove BOM if present
    if (sqlString.charCodeAt(0) === 0xFEFF) sqlString = sqlString.slice(1);

    // 0. Detect currently connected database to guarantee restore ONLY targets and overrides this active DB
    const [dbRow] = await db.query('SELECT DATABASE() as currentDb');
    const currentDb = dbRow[0]?.currentDb || process.env.DB_NAME || 'hlynk';

    // Strip any hardcoded CREATE DATABASE or USE statements in the uploaded dump so it cannot divert to another database
    sqlString = sqlString.replace(/CREATE\s+DATABASE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?[a-zA-Z0-9_]+`?\s*;/gi, '');
    sqlString = sqlString.replace(/USE\s+`?[a-zA-Z0-9_]+`?\s*;/gi, '');

    // Strip qualified table names like `some_db`.`user` -> `user`
    sqlString = sqlString.replace(/`[a-zA-Z0-9_]+`\.(`[a-zA-Z0-9_]+`)/g, '$1');

    // Preserve the current admin session so the administrator is not forcefully disconnected after restore
    const adminSessionId = req.user?.sessionId;
    let savedAdminSession = null;
    if (adminSessionId) {
      const [sessRows] = await db.query('SELECT * FROM session WHERE id = ?', [adminSessionId]).catch(() => [[]]);
      if (sessRows.length > 0) savedAdminSession = sessRows[0];
    }

    // 1. Normalize legacy varchar(50) tenantId definitions in tables referencing tenant(id) (varchar(191))
    sqlString = sqlString.replace(/(`?tenantId`?\s+varchar)\(50\)/gi, '$1(191)');

    // 2. Normalize collations: convert all utf8mb4_0900_ai_ci to utf8mb4_unicode_ci
    // to prevent Foreign Key incompatibility (Error 3780) and "Illegal mix of collations"
    sqlString = sqlString.replace(/utf8mb4_0900_ai_ci/gi, 'utf8mb4_unicode_ci');
    sqlString = sqlString.replace(/CHARSET=utf8mb4(?!\s+COLLATE)/gi, 'CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');

    // 3. Fix invalid stringified JS objects in JSON columns (e.g. '[object Object]') to NULL
    sqlString = sqlString.replaceAll("'[object Object]'", 'NULL');

    // 4. Split into individual SQL statements safely:
    let rawStatements = [];
    if (sqlString.includes('-- STATEMENT_BOUNDARY --')) {
      rawStatements = sqlString.split('\n-- STATEMENT_BOUNDARY --\n');
    } else {
      rawStatements = sqlString.split(/;\s*(?:\r?\n|$)/);
    }

    const statements = rawStatements
      .map(s => s.trim())
      .filter(s => s.length > 0 && !s.startsWith('--') && !s.startsWith('/*'));

    // Process each statement with precise per-statement JSON fixes
    const cleanedStatements = statements.map(stmt => {
      // Fix bare activeModules in tenant rows: e.g. 'POS') -> '["POS"]')
      if (/^INSERT INTO `?tenant`?/i.test(stmt)) {
        return stmt.replace(
          /,\s*'([A-Za-z][A-Za-z0-9_]*)'\s*\)/g,
          (m, word) => `, '["${word}"]')`
        );
      }

      // Fix unbracketed permissions in user rows
      if (/^INSERT INTO `?user`?/i.test(stmt)) {
        // Step 1: multi-value permissions e.g. 'sales', 'customers'
        stmt = stmt.replace(
          /(?<=[,\s])('(?:[a-zA-Z][a-zA-Z0-9_]*)'(?:,\s*'[a-zA-Z][a-zA-Z0-9_]*')+)(?=,\s*[01]\s*,)/g,
          (match) => {
            const perms = [...match.matchAll(/'([^']+)'/g)].map(m2 => m2[1]);
            return `'${JSON.stringify(perms)}'`;
          }
        );
        // Step 2: single bare permission string e.g. 'sales'
        stmt = stmt.replace(
          /(?<=[,\s])'([a-zA-Z][a-zA-Z0-9_]*)'(?=,\s*[01]\s*,)/g,
          (match, word) => `'["${word}"]'`
        );
        return stmt;
      }

      return stmt;
    });

    // Create a dedicated connection for execution
    restoreConn = await mysql.createConnection({
      uri: process.env.DATABASE_URL,
      host: process.env.DB_HOST,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: currentDb
    });

    await restoreConn.query('SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;');
    await restoreConn.query('SET FOREIGN_KEY_CHECKS = 0;');
    await restoreConn.query(`USE \`${currentDb}\`;`);

    for (let i = 0; i < cleanedStatements.length; i++) {
      await restoreConn.query(cleanedStatements[i]);
    }

    await restoreConn.query('SET FOREIGN_KEY_CHECKS = 1;');

    // Re-run auto migrations to ensure columns added to newer schema (e.g. isImpersonation, displacedBy) exist
    await runAutoMigrations().catch(e => console.warn('⚠️ [RESTORE] Post-restore migration warning:', e.message));

    // Restore the current admin's session so the UI continues working seamlessly
    if (savedAdminSession) {
      await db.query(`
        INSERT INTO session (id, userId, token, userAgent, ipAddress, isActive, isImpersonation, createdAt, lastActive)
        VALUES (?, ?, ?, ?, ?, 1, ?, NOW(), NOW())
        ON DUPLICATE KEY UPDATE isActive = 1, lastActive = NOW()
      `, [
        savedAdminSession.id,
        savedAdminSession.userId,
        savedAdminSession.token,
        savedAdminSession.userAgent || 'Admin Restore',
        savedAdminSession.ipAddress || req.ip || '0.0.0.0',
        savedAdminSession.isImpersonation ? 1 : 0
      ]).catch(e => console.warn('⚠️ [RESTORE] Session preserve notice:', e.message));
    }

    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt) 
      VALUES (?, 'SYSTEM', ?, 'System Restored', 'Security', ?, NOW())
    `, [ulid(), req.user.userId, `Admin restored database overriding ${currentDb}`]);

    return res.json({ 
      success: true, 
      message: `Database '${currentDb}' successfully overwritten from backup file!`,
      targetDb: currentDb
    });
  } catch (err) {
    console.error('❌ LIVE SQL RESTORE API FAILED:', err);
    return res.status(500).json({ success: false, message: 'Restore failed: ' + err.message });
  } finally {
    if (restoreConn) {
      await restoreConn.query('SET FOREIGN_KEY_CHECKS = 1;').catch(() => { });
      await restoreConn.end();
    }
  }
};

export const clearTableData = async (req, res) => {
  const { table, tenantId } = req.body;
  const adminId = req.user.userId;

  const allowedTables = ['payment', 'activitylog', 'mpesalog', 'notification', 'sale', 'expense', 'product', 'customer', 'request', 'payout'];
  if (!allowedTables.includes(table)) {
    return res.status(400).json({ success: false, message: 'Invalid or protected table.' });
  }

  // Server-side enforcement: tenantId is always required — no global wipes via raw API
  if (!tenantId || typeof tenantId !== 'string' || tenantId.trim() === '') {
    return res.status(400).json({ success: false, message: 'tenantId is required. Global table purges are not permitted via API.' });
  }

  try {
    const [resDel] = await db.query(`DELETE FROM ${table} WHERE tenantId = ?`, [tenantId]);
    const affectedRows = resDel.affectedRows;

    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt)
      VALUES (?, 'SYSTEM', ?, 'Table Purged', 'Maintenance', ?, NOW())
    `, [ulid(), adminId, `Super Admin purged ${table} table (${affectedRows} rows deleted for tenant ${tenantId})`]);

    return res.json({ success: true, message: `Successfully cleared ${affectedRows} records from ${table}.` });
  } catch (err) {
    console.error('[CLEAR-TABLE]', err);
    return res.status(500).json({ success: false, message: 'Failed to clear table data.' });
  }
};

export const deleteRecord = async (req, res) => {
  const { table, id } = req.body;
  const adminId = req.user.userId;

  const allowedTables = ['payment', 'activitylog', 'mpesalog', 'notification', 'sale', 'expense', 'product', 'customer', 'request', 'payout', 'user', 'tenant'];
  if (!allowedTables.includes(table)) {
    return res.status(400).json({ success: false, message: 'Invalid table for record deletion.' });
  }

  try {
    const [result] = await db.query(`DELETE FROM ${table} WHERE id = ?`, [id]);

    await db.query(`
      INSERT INTO activitylog (id, tenantId, userId, action, logName, details, createdAt)
      VALUES (?, 'SYSTEM', ?, 'Record Deleted', 'Maintenance', ?, NOW())
    `, [ulid(), adminId, `Super Admin deleted record #${id} from ${table}`]);

    return res.json({ success: true, message: `Record deleted successfully from ${table}.` });
  } catch (err) {
    console.error('Delete Record Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete record: ' + err.message });
  }
};

export const getSystemNotifications = async (req, res) => {
  const { search = '', page = 1, limit = 10 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);
  const adminTenantId = req.user.tenantId;

  try {
    let query = `
      SELECT n.*, 
             ANY_VALUE(t.businessName) as shopName, 
             ANY_VALUE(u.name) as shopOwnerName
      FROM notification n
      LEFT JOIN tenant t ON n.relatedTenantId = t.id
      LEFT JOIN user u ON u.tenantId = t.id AND u.role = 'PROVIDER'
      WHERE n.tenantId = ?
    `;
    const queryParams = [adminTenantId];

    if (search) {
      query += ` AND (n.title LIKE ? OR n.message LIKE ? OR t.businessName LIKE ? OR u.name LIKE ?)`;
      queryParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    query += ` GROUP BY n.id ORDER BY n.createdAt DESC LIMIT ? OFFSET ?`;
    queryParams.push(Number(limit), offset);

    const [items] = await db.query(query, queryParams);

    let countQuery = `
      SELECT COUNT(DISTINCT n.id) as total 
      FROM notification n
      LEFT JOIN tenant t ON n.relatedTenantId = t.id
      LEFT JOIN user u ON u.tenantId = t.id AND u.role = 'PROVIDER'
      WHERE n.tenantId = ?
    `;
    const countParams = [adminTenantId];

    if (search) {
      countQuery += ` AND (n.title LIKE ? OR n.message LIKE ? OR t.businessName LIKE ? OR u.name LIKE ?)`;
      countParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const [countRes] = await db.query(countQuery, countParams);
    const total = countRes[0].total;

    return res.json({
      success: true,
      data: {
        items,
        pagination: { total, pages: Math.ceil(total / Number(limit)), page: Number(page), limit: Number(limit) }
      }
    });
  } catch (err) {
    console.error('getSystemNotifications Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch notifications' });
  }
};

export const deleteSystemNotification = async (req, res) => {
  try {
    await db.query('DELETE FROM notification WHERE id = ? AND tenantId = ?', [req.params.id, req.user.tenantId]);
    return res.json({ success: true, message: 'Notification deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to delete notification' });
  }
};

export const getCloudBackupOverview = async (req, res) => {
  try {
    const { getBackupStatus } = await import('../daemon/backup.js');
    const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    const status = await getBackupStatus(forceRefresh);
    return res.json({ success: true, data: status });
  } catch (err) {
    console.error('getCloudBackupOverview Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve backup status: ' + err.message });
  }
};

export const triggerCloudBackup = async (req, res) => {
  try {
    const { runBackup, getBackupStatus, invalidateBackupStatusCache } = await import('../daemon/backup.js');
    await runBackup();
    invalidateBackupStatusCache();
    const status = await getBackupStatus(true);
    return res.json({ success: true, message: 'Cloud backup snapshot executed successfully!', data: status });
  } catch (err) {
    console.error('triggerCloudBackup Error:', err);
    return res.status(500).json({ success: false, message: 'Backup execution failed: ' + err.message });
  }
};

// -------------------------------------------------
// Cloud Storage (MinIO) CRUD & Uploader Attribution
// -------------------------------------------------
const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'avif']);

const extractMinioObjectKey = (raw) => {
  if (!raw || typeof raw !== 'string') return '';
  let value = raw.trim();
  if (!value) return '';

  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      // keep raw
    }
  } else {
    value = value.split('?')[0].split('#')[0];
  }

  value = value.replace(/^\/+/, '');
  const storageMatch = value.match(/^api\/v1\/storage\/[^/]+\/(.+)$/i);
  if (storageMatch) {
    value = storageMatch[1];
  } else if (value.startsWith(`${bucketName}/`)) {
    value = value.slice(bucketName.length + 1);
  } else if (value.startsWith('uploads/')) {
    value = value.slice('uploads/'.length);
  }

  try {
    value = decodeURIComponent(value);
  } catch {
    // ignore malformed URI sequences
  }

  if (value.includes('..')) return '';
  return value.replace(/^\/+/, '');
};

const listAllMinioObjects = () =>
  new Promise((resolve, reject) => {
    const objects = [];
    const stream = minioClient.listObjectsV2(bucketName, '', true);
    stream.on('data', (obj) => {
      if (obj && obj.name && !obj.name.endsWith('/')) {
        objects.push(obj);
      }
    });
    stream.on('error', (err) => reject(err));
    stream.on('end', () => resolve(objects));
  });

const streamToBuffer = (stream) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('error', (err) => reject(err));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });

const MEDIA_INDEX_TTL_MS = 60_000;
let mediaIndexCache = null;
let mediaIndexCachedAt = 0;
let mediaIndexInFlight = null;
const statMetaCache = new Map();

const invalidateMediaIndexCache = () => {
  mediaIndexCache = null;
  mediaIndexCachedAt = 0;
};

const recomputeOwners = (files) => {
  const ownersMap = new Map();
  for (const f of files) {
    const existing = ownersMap.get(f.ownerId);
    if (existing) {
      existing.count += 1;
      existing.totalSize += f.size;
    } else {
      ownersMap.set(f.ownerId, {
        ownerId: f.ownerId,
        ownerName: f.ownerName,
        businessName: f.businessName,
        count: 1,
        totalSize: f.size
      });
    }
  }
  return Array.from(ownersMap.values()).sort((a, b) => a.businessName.localeCompare(b.businessName));
};

const buildMediaIndex = async () => {
  const [
    objects,
    [productRows],
    [providerRows],
    [userRows],
    [resourceRows],
    [requestRows],
    [etimsRows],
    [tenantRows]
  ] = await Promise.all([
    listAllMinioObjects(),
    db.query(`
      SELECT p.imageUrl, p.name AS itemName, p.tenantId, t.businessName
      FROM product p
      LEFT JOIN tenant t ON t.id = p.tenantId
      WHERE p.imageUrl IS NOT NULL AND p.imageUrl != ''
    `).catch(() => [[]]),
    db.query(`
      SELECT pr.photoUrl, pr.operationalSettings, pr.name AS providerName, pr.tenantId, t.businessName
      FROM provider pr
      LEFT JOIN tenant t ON t.id = pr.tenantId
    `).catch(() => [[]]),
    db.query(`
      SELECT u.photoUrl, u.name AS userName, u.email, u.tenantId, t.businessName
      FROM user u
      LEFT JOIN tenant t ON t.id = u.tenantId
      WHERE u.photoUrl IS NOT NULL AND u.photoUrl != ''
    `).catch(() => [[]]),
    db.query(`
      SELECT r.name AS itemName, r.metadata, r.tenantId, t.businessName
      FROM resource r
      LEFT JOIN tenant t ON t.id = r.tenantId
      WHERE r.metadata IS NOT NULL
    `).catch(() => [[]]),
    db.query(`
      SELECT req.tenantId, req.message, t.businessName
      FROM request req
      LEFT JOIN tenant t ON t.id = req.tenantId
      WHERE req.message IS NOT NULL
        AND (req.message LIKE '%/storage/%' OR req.message LIKE '%receipts/%')
    `).catch(() => [[]]),
    db.query(`
      SELECT ec.provider_id AS tenantId, ec.certificate_b64, t.businessName
      FROM etims_credentials ec
      LEFT JOIN tenant t ON t.id = ec.provider_id
      WHERE ec.certificate_b64 LIKE 'certs/%'
    `).catch(() => [[]]),
    db.query(`
      SELECT id, businessName
      FROM tenant
      ORDER BY businessName ASC
    `).catch(() => [[]])
  ]);

  const keyToOwner = new Map();
  const basenameToOwner = new Map();
  const ambiguousBasenames = new Set();
  const tenantNameById = new Map();
  for (const t of tenantRows || []) {
    if (t.id) tenantNameById.set(String(t.id), t.businessName || 'Unnamed Business');
  }

  const registerAttribution = (rawUrl, info) => {
    const key = extractMinioObjectKey(rawUrl);
    if (!key) return;
    if (!keyToOwner.has(key)) {
      keyToOwner.set(key, info);
    }
    const base = key.split('/').pop();
    if (base && !ambiguousBasenames.has(base)) {
      const existing = basenameToOwner.get(base);
      if (!existing) {
        basenameToOwner.set(base, info);
      } else if (existing.ownerId !== info.ownerId) {
        basenameToOwner.delete(base);
        ambiguousBasenames.add(base);
      }
    }
  };

  for (const row of productRows || []) {
    const label = row.businessName || 'Unknown Business';
    registerAttribution(row.imageUrl, {
      ownerId: row.tenantId ? String(row.tenantId) : 'unassigned',
      ownerName: label,
      businessName: label,
      source: 'product',
      linkedItem: row.itemName || null
    });
  }

  for (const row of providerRows || []) {
    const label = row.businessName || row.providerName || 'Unknown Business';
    const baseInfo = {
      ownerId: row.tenantId ? String(row.tenantId) : 'unassigned',
      ownerName: row.providerName || label,
      businessName: label,
      source: 'provider',
      linkedItem: row.providerName || label
    };
    if (row.photoUrl) registerAttribution(row.photoUrl, baseInfo);

    if (row.operationalSettings) {
      try {
        const settings = typeof row.operationalSettings === 'string'
          ? JSON.parse(row.operationalSettings)
          : row.operationalSettings;
        for (const field of ['logoUrl', 'bannerUrl', 'coverUrl', 'avatarUrl', 'photoUrl']) {
          if (settings?.[field]) {
            registerAttribution(settings[field], baseInfo);
          }
        }
      } catch {
        // ignore invalid JSON
      }
    }
  }

  for (const row of userRows || []) {
    const label = row.businessName || row.userName || row.email || 'User';
    registerAttribution(row.photoUrl, {
      ownerId: row.tenantId ? String(row.tenantId) : `user:${row.email || row.userName || 'unknown'}`,
      ownerName: row.userName || row.email || label,
      businessName: row.businessName || 'User Profile',
      source: 'user',
      linkedItem: row.userName || row.email || null
    });
  }

  for (const row of resourceRows || []) {
    const label = row.businessName || 'Unknown Business';
    const info = {
      ownerId: row.tenantId ? String(row.tenantId) : 'unassigned',
      ownerName: label,
      businessName: label,
      source: 'resource',
      linkedItem: row.itemName || null
    };
    if (row.metadata) {
      try {
        const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
        for (const field of ['imageUrl', 'thumbnailUrl', 'photoUrl', 'bannerUrl']) {
          if (meta?.[field]) registerAttribution(meta[field], info);
        }
        for (const arrField of ['images', 'gallery']) {
          if (Array.isArray(meta?.[arrField])) {
            for (const img of meta[arrField]) {
              if (typeof img === 'string') registerAttribution(img, info);
              else if (img?.url) registerAttribution(img.url, info);
            }
          }
        }
      } catch {
        // ignore invalid metadata JSON
      }
    }
  }

  for (const row of requestRows || []) {
    const label = row.businessName || 'Unknown Business';
    const info = {
      ownerId: row.tenantId ? String(row.tenantId) : 'unassigned',
      ownerName: label,
      businessName: label,
      source: 'receipt',
      linkedItem: 'Payment Receipt'
    };
    try {
      const msg = typeof row.message === 'string' ? JSON.parse(row.message) : row.message;
      if (msg?.receiptUrl) registerAttribution(msg.receiptUrl, info);
      if (msg?.paymentEvidence?.receiptUrl) registerAttribution(msg.paymentEvidence.receiptUrl, info);
    } catch {
      // ignore invalid JSON
    }
  }

  for (const row of etimsRows || []) {
    const label = row.businessName || 'Unknown Business';
    registerAttribution(row.certificate_b64, {
      ownerId: row.tenantId ? String(row.tenantId) : 'unassigned',
      ownerName: label,
      businessName: label,
      source: 'etims',
      linkedItem: 'eTIMS Certificate'
    });
  }

  let totalSize = 0;
  let imageCount = 0;
  let documentCount = 0;
  const folderSet = new Set();

  const files = objects
    .map((obj) => {
      const parts = obj.name.split('/');
      const name = parts[parts.length - 1] || obj.name;
      const folder = parts.length > 1 ? parts.slice(0, -1).join('/') : 'root';
      const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
      const type = IMAGE_EXTENSIONS.has(ext) ? 'IMAGE' : 'DOCUMENT';
      const size = Number(obj.size || 0);
      totalSize += size;
      if (type === 'IMAGE') imageCount += 1;
      else documentCount += 1;
      folderSet.add(folder);

      let owner = keyToOwner.get(obj.name) || basenameToOwner.get(name);
      if (!owner && folder === 'certs') {
        const prefixId = name.split('-')[0];
        if (prefixId && tenantNameById.has(prefixId)) {
          const biz = tenantNameById.get(prefixId);
          owner = {
            ownerId: prefixId,
            ownerName: biz,
            businessName: biz,
            source: 'etims',
            linkedItem: 'eTIMS Certificate'
          };
        }
      }
      if (!owner) {
        const lower = obj.name.toLowerCase();
        if (lower.startsWith('backups/') || lower.startsWith('db-backups/') || lower.endsWith('.sql') || lower.endsWith('.sql.gz')) {
          owner = {
            ownerId: 'system',
            ownerName: 'System Backups',
            businessName: 'System Backups',
            source: 'backup',
            linkedItem: null
          };
        } else {
          const cachedMeta = statMetaCache.get(`${obj.name}:${obj.etag || ''}`);
          if (cachedMeta) {
            owner = cachedMeta;
          } else {
            owner = {
              ownerId: 'unassigned',
              ownerName: 'Unassigned / Orphan',
              businessName: 'Unassigned',
              source: 'minio',
              linkedItem: null,
              needsStat: true
            };
          }
        }
      }

      const publicUrl = buildPublicStorageUrl(obj.name);
      const versionedUrl = obj.etag ? `${publicUrl}?v=${encodeURIComponent(obj.etag)}` : publicUrl;

      return {
        name,
        path: obj.name,
        url: versionedUrl,
        type,
        folder,
        size,
        lastModified: obj.lastModified ? new Date(obj.lastModified).toISOString() : null,
        etag: obj.etag || null,
        ownerId: owner.ownerId,
        ownerName: owner.ownerName,
        businessName: owner.businessName,
        source: owner.source,
        linkedItem: owner.linkedItem || null,
        _needsStat: Boolean(owner.needsStat)
      };
    })
    .sort((a, b) => new Date(b.lastModified || 0).getTime() - new Date(a.lastModified || 0).getTime());

  return {
    files,
    tenantNameById,
    stats: {
      totalFiles: files.length,
      totalSize,
      imageCount,
      documentCount
    },
    folders: Array.from(folderSet).sort((a, b) => a.localeCompare(b)),
    owners: recomputeOwners(files),
    tenants: (tenantRows || []).map((t) => ({ id: String(t.id), businessName: t.businessName })),
    cachedAt: Date.now()
  };
};

const getMediaIndex = async (forceRefresh = false) => {
  const now = Date.now();
  if (!forceRefresh && mediaIndexCache && now - mediaIndexCachedAt < MEDIA_INDEX_TTL_MS) {
    return { index: mediaIndexCache, fromCache: true };
  }
  if (!forceRefresh && mediaIndexInFlight) {
    const index = await mediaIndexInFlight;
    return { index, fromCache: true };
  }

  mediaIndexInFlight = buildMediaIndex().then((idx) => {
    mediaIndexCache = idx;
    mediaIndexCachedAt = Date.now();
    return idx;
  });

  try {
    const index = await mediaIndexInFlight;
    return { index, fromCache: false };
  } finally {
    mediaIndexInFlight = null;
  }
};

export const getMedia = async (req, res) => {
  try {
    const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    const page = Math.max(1, parseInt(req.query?.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query?.limit, 10) || 24));
    const search = String(req.query?.search || '').trim().toLowerCase();
    const folder = String(req.query?.folder || 'all');
    const owner = String(req.query?.owner || 'all');
    const type = String(req.query?.type || 'ALL').toUpperCase();

    const { index, fromCache } = await getMediaIndex(forceRefresh);

    const filtered = index.files.filter((file) => {
      if (folder !== 'all' && file.folder !== folder) return false;
      if (owner !== 'all' && file.ownerId !== owner) return false;
      if (type !== 'ALL' && file.type !== type) return false;
      if (search) {
        const hay = `${file.name} ${file.path} ${file.ownerName} ${file.businessName} ${file.linkedItem || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const total = filtered.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, pages);
    const start = (safePage - 1) * limit;
    const pageSlice = filtered.slice(start, start + limit);

    // Lazily stat only unmapped objects on the current page (bounded ETag cache)
    const needStat = pageSlice.filter((item) => item._needsStat);
    if (needStat.length > 0) {
      if (statMetaCache.size > 2000) statMetaCache.clear();
      await Promise.all(
        needStat.map(async (item) => {
          try {
            const stat = await minioClient.statObject(bucketName, item.path);
            const meta = stat?.metaData || {};
            const metaTenantId = meta['x-amz-meta-tenant-id'] || meta['tenant-id'];
            const metaOwnerName = meta['x-amz-meta-owner-name'] || meta['owner-name'];
            if (metaTenantId || metaOwnerName) {
              const resolvedBiz = (metaTenantId && index.tenantNameById.get(String(metaTenantId))) || metaOwnerName || 'Admin Upload';
              const resolved = {
                ownerId: metaTenantId ? String(metaTenantId) : `meta:${resolvedBiz}`,
                ownerName: metaOwnerName || resolvedBiz,
                businessName: resolvedBiz,
                source: 'minio-meta',
                linkedItem: null
              };
              statMetaCache.set(`${item.path}:${item.etag || ''}`, resolved);
              Object.assign(item, resolved);
            } else {
              statMetaCache.set(`${item.path}:${item.etag || ''}`, {
                ownerId: 'unassigned',
                ownerName: 'Unassigned / Orphan',
                businessName: 'Unassigned',
                source: 'minio',
                linkedItem: null
              });
            }
          } catch {
            // ignore stat error
          } finally {
            item._needsStat = false;
          }
        })
      );
      index.owners = recomputeOwners(index.files);
    }

    const sanitizedPageItems = pageSlice.map(({ _needsStat, ...rest }) => rest);

    return res.json({
      success: true,
      data: sanitizedPageItems,
      pagination: { page: safePage, limit, total, pages },
      stats: index.stats,
      folders: index.folders,
      owners: index.owners,
      tenants: index.tenants,
      bucket: bucketName,
      cachedAt: new Date(index.cachedAt).toISOString(),
      fromCache
    });
  } catch (err) {
    console.error('getMedia Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to list MinIO storage objects: ' + err.message });
  }
};

export const uploadMedia = async (req, res) => {
  try {
    const rawFiles = req.files?.files || req.files?.file;
    if (!rawFiles) {
      return res.status(400).json({ success: false, message: 'No file(s) provided for upload.' });
    }

    const fileList = Array.isArray(rawFiles) ? rawFiles : [rawFiles];
    const folder = (req.body?.folder || 'general').trim() || 'general';
    const tenantId = req.body?.tenantId ? String(req.body.tenantId).trim() : '';
    let ownerName = req.body?.ownerName ? String(req.body.ownerName).trim() : '';

    if (tenantId && !ownerName) {
      const [rows] = await db.query('SELECT businessName FROM tenant WHERE id = ? LIMIT 1', [tenantId]).catch(() => [[]]);
      if (rows?.[0]?.businessName) ownerName = rows[0].businessName;
    }

    if (!ownerName && req.user?.name) {
      ownerName = req.user.name;
    }

    const uploaded = [];
    for (const file of fileList) {
      const url = await uploadFile(file, folder, { tenantId, ownerName });
      uploaded.push({
        name: file.name,
        url,
        path: extractMinioObjectKey(url),
        folder,
        ownerId: tenantId || 'admin',
        ownerName: ownerName || 'Admin'
      });
    }

    invalidateMediaIndexCache();

    return res.status(201).json({
      success: true,
      message: `Uploaded ${uploaded.length} file${uploaded.length === 1 ? '' : 's'} to MinIO.`,
      data: uploaded
    });
  } catch (err) {
    console.error('uploadMedia Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to upload file(s): ' + err.message });
  }
};

export const updateMedia = async (req, res) => {
  try {
    const { path: rawPath, newName, newFolder, tenantId } = req.body || {};
    const oldKey = extractMinioObjectKey(rawPath);
    if (!oldKey) {
      return res.status(400).json({ success: false, message: 'Invalid or missing file path.' });
    }

    const oldParts = oldKey.split('/');
    const oldName = oldParts[oldParts.length - 1];
    const oldFolder = oldParts.length > 1 ? oldParts.slice(0, -1).join('/') : '';

    let targetFolder = oldFolder;
    if (typeof newFolder === 'string') {
      const cleaned = newFolder.trim().replace(/^\/+|\/+$/g, '').replace(/\.\./g, '');
      targetFolder = cleaned === 'root' ? '' : cleaned;
    }

    let targetName = oldName;
    if (typeof newName === 'string' && newName.trim()) {
      const cleanedName = newName.trim().replace(/[\\/]/g, '_').replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '_');
      const oldExt = oldName.includes('.') ? `.${oldName.split('.').pop()}` : '';
      const hasExt = cleanedName.includes('.');
      targetName = hasExt || !oldExt ? cleanedName : `${cleanedName}${oldExt}`;
    }

    const newKey = targetFolder ? `${targetFolder}/${targetName}` : targetName;
    const hasTenantUpdate = typeof tenantId === 'string';
    if (newKey === oldKey && !hasTenantUpdate) {
      return res.json({
        success: true,
        message: 'No changes made.',
        data: { path: oldKey, url: buildPublicStorageUrl(oldKey), name: oldName, folder: oldFolder || 'root' }
      });
    }

    const stat = await minioClient.statObject(bucketName, oldKey);
    const objectStream = await minioClient.getObject(bucketName, oldKey);
    const buffer = await streamToBuffer(objectStream);

    const putHeaders = {
      'Content-Type': stat?.metaData?.['content-type'] || 'application/octet-stream'
    };

    if (hasTenantUpdate) {
      const cleanTenantId = tenantId.trim();
      if (cleanTenantId) {
        const [rows] = await db.query('SELECT businessName FROM tenant WHERE id = ? LIMIT 1', [cleanTenantId]).catch(() => [[]]);
        const bizName = rows?.[0]?.businessName || 'Provider';
        putHeaders['x-amz-meta-tenant-id'] = cleanTenantId;
        putHeaders['x-amz-meta-owner-name'] = bizName.slice(0, 120);
        statMetaCache.set(`${newKey}:${stat?.etag || ''}`, {
          ownerId: cleanTenantId,
          ownerName: bizName,
          businessName: bizName,
          source: 'minio-meta',
          linkedItem: null
        });
      } else {
        statMetaCache.delete(`${oldKey}:${stat?.etag || ''}`);
      }
    } else {
      if (stat?.metaData?.['x-amz-meta-tenant-id']) {
        putHeaders['x-amz-meta-tenant-id'] = stat.metaData['x-amz-meta-tenant-id'];
      }
      if (stat?.metaData?.['x-amz-meta-owner-name']) {
        putHeaders['x-amz-meta-owner-name'] = stat.metaData['x-amz-meta-owner-name'];
      }
    }

    await minioClient.putObject(bucketName, newKey, buffer, buffer.length, putHeaders);
    if (newKey !== oldKey) {
      await minioClient.removeObject(bucketName, oldKey);
      const newUrl = buildPublicStorageUrl(newKey);
      const oldUrlPattern = `%/${oldKey}`;
      await Promise.all([
        db.query('UPDATE product SET imageUrl = ? WHERE imageUrl LIKE ?', [newUrl, oldUrlPattern]).catch(() => {}),
        db.query('UPDATE provider SET photoUrl = ? WHERE photoUrl LIKE ?', [newUrl, oldUrlPattern]).catch(() => {}),
        db.query('UPDATE user SET photoUrl = ? WHERE photoUrl LIKE ?', [newUrl, oldUrlPattern]).catch(() => {})
      ]);
    }

    invalidateMediaIndexCache();

    return res.json({
      success: true,
      message: 'File updated in MinIO.',
      data: {
        path: newKey,
        url: buildPublicStorageUrl(newKey),
        name: targetName,
        folder: targetFolder || 'root'
      }
    });
  } catch (err) {
    console.error('updateMedia Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update file: ' + err.message });
  }
};

export const assignMediaProvider = async (req, res) => {
  try {
    const rawPaths = Array.isArray(req.body?.paths) ? req.body.paths : [];
    const tenantId = typeof req.body?.tenantId === 'string' ? req.body.tenantId.trim() : '';
    const keys = Array.from(new Set(rawPaths.map(extractMinioObjectKey).filter(Boolean)));
    if (keys.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid file paths provided.' });
    }
    if (!tenantId) {
      return res.status(400).json({ success: false, message: 'Please select a provider to assign.' });
    }

    const [rows] = await db.query('SELECT businessName FROM tenant WHERE id = ? LIMIT 1', [tenantId]).catch(() => [[]]);
    if (!rows?.[0]) {
      return res.status(404).json({ success: false, message: 'Selected provider was not found.' });
    }
    const businessName = rows[0].businessName || 'Provider';

    let updated = 0;
    for (const key of keys) {
      try {
        const stat = await minioClient.statObject(bucketName, key);
        const objectStream = await minioClient.getObject(bucketName, key);
        const buffer = await streamToBuffer(objectStream);
        await minioClient.putObject(bucketName, key, buffer, buffer.length, {
          'Content-Type': stat?.metaData?.['content-type'] || 'application/octet-stream',
          'x-amz-meta-tenant-id': tenantId,
          'x-amz-meta-owner-name': businessName.slice(0, 120)
        });
        statMetaCache.delete(`${key}:${stat?.etag || ''}`);
        updated += 1;
      } catch (err) {
        console.warn(`assignMediaProvider warning for ${key}:`, err.message);
      }
    }

    invalidateMediaIndexCache();
    return res.json({
      success: true,
      message: `Assigned ${updated} file${updated === 1 ? '' : 's'} to ${businessName}.`,
      data: { updated, tenantId, businessName }
    });
  } catch (err) {
    console.error('assignMediaProvider Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to assign provider: ' + err.message });
  }
};

export const deleteMedia = async (req, res) => {
  try {
    const objectKey = extractMinioObjectKey(req.body?.path);
    if (!objectKey) {
      return res.status(400).json({ success: false, message: 'Valid file path is required.' });
    }

    await minioClient.removeObject(bucketName, objectKey);
    invalidateMediaIndexCache();
    return res.json({ success: true, message: 'File deleted from MinIO.' });
  } catch (err) {
    console.error('deleteMedia Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete file: ' + err.message });
  }
};

export const bulkDeleteMedia = async (req, res) => {
  try {
    const rawPaths = Array.isArray(req.body?.paths) ? req.body.paths : [];
    const keys = Array.from(new Set(rawPaths.map(extractMinioObjectKey).filter(Boolean)));
    if (keys.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid file paths provided.' });
    }

    await minioClient.removeObjects(bucketName, keys);
    invalidateMediaIndexCache();
    return res.json({
      success: true,
      message: `Deleted ${keys.length} file${keys.length === 1 ? '' : 's'} from MinIO.`,
      deleted: keys.length
    });
  } catch (err) {
    console.error('bulkDeleteMedia Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete selected files: ' + err.message });
  }
};
