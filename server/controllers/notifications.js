import { db } from '../dbms/mysql.js';
import webPush from 'web-push';
import { ulid } from 'ulid';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { sendBroadcastEmail } from '../utils/email.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '../.env'), quiet: true });


// Initialize web-push with VAPID key
const setupWebPush = () => {
    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;
    const email = process.env.VAPID_EMAIL || 'mailto:support@hlynk.co.ke';

    if (publicKey && privateKey) {
        try {
            webPush.setVapidDetails(email, publicKey, privateKey);
        } catch (err) {
            console.warn('⚠️ WebPush VAPID key initialization failed:', err.message);
        }
    }
};

setupWebPush();

export const subscribe = async (req, res) => {
    try {
        const { subscription } = req.body;
        const userId = req.user.userId || req.user.id;
        const tenantId = req.user.tenantId;

        // Check if subscription already exists for this endpoint
        const [existing] = await db.query('SELECT id FROM push_subscriptions WHERE endpoint = ?', [subscription.endpoint]);

        if (existing.length > 0) {
            // Update existing subscription
            await db.query(
                'UPDATE push_subscriptions SET userId = ?, tenantId = ?, p256dh = ?, auth = ?, updatedAt = NOW() WHERE endpoint = ?',
                [userId, tenantId || null, subscription.keys.p256dh, subscription.keys.auth, subscription.endpoint]
            );
        } else {
            // Insert new subscription
            await db.query(
                'INSERT INTO push_subscriptions (id, userId, tenantId, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?, ?)',
                [ulid(), userId, tenantId || null, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
            );
        }

        res.status(201).json({ success: true, message: 'Subscribed successfully' });
    } catch (error) {
        console.error('Push Subscribe Error:', error);
        res.status(500).json({ success: false, message: 'Failed to subscribe' });
    }
};

export const unsubscribe = async (req, res) => {
    try {
        const { endpoint } = req.body;
        await db.query('DELETE FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
        res.status(200).json({ success: true, message: 'Unsubscribed successfully' });
    } catch (error) {
        console.error('Push Unsubscribe Error:', error);
        res.status(500).json({ success: false, message: 'Failed to unsubscribe' });
    }
};

export const sendTestNotification = async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id;
        const [subs] = await db.query('SELECT * FROM push_subscriptions WHERE userId = ?', [userId]);

        if (subs.length === 0) {
            return res.status(404).json({ success: false, message: 'No subscriptions found for this user' });
        }

        const payload = JSON.stringify({
            title: 'Test Notification',
            body: 'This is a test push notification from hlynk!',
            icon: '/logo.png',
            sound: '/assets/tone/loud.wav',
            data: { url: '/dashboard' }
        });

        const results = await Promise.all(subs.map(async (sub) => {
            const pushSubscription = {
                endpoint: sub.endpoint,
                keys: {
                    p256dh: sub.p256dh,
                    auth: sub.auth
                }
            };

            try {
                await webPush.sendNotification(pushSubscription, payload);
                return { endpoint: sub.endpoint, success: true };
            } catch (err) {
                console.error(`Failed to send push to ${sub.endpoint}:`, err);
                if (err.statusCode === 410 || err.statusCode === 404) {
                    // Subscription expired or no longer valid
                    await db.query('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]);
                }
                return { endpoint: sub.endpoint, success: false, error: err.message };
            }
        }));

        res.status(200).json({ success: true, results });
    } catch (error) {
        console.error('Test Push Error:', error);
        res.status(500).json({ success: false, message: 'Failed to send test notification' });
    }
};

// Utility to send push to a specific tenant
export const sendPushToTenant = async (tenantId, message) => {
    try {
        const [subs] = await db.query('SELECT * FROM push_subscriptions WHERE tenantId = ?', [tenantId]);
        if (subs.length === 0) return;

        // Query current unread notifications count for device badge
        let unreadCount = 1;
        try {
            const [[countRes]] = await db.query(
                'SELECT COUNT(*) as unreadCount FROM notification WHERE (tenantId = ? OR tenantId IS NULL) AND status = 0',
                [tenantId]
            );
            unreadCount = Number(countRes?.unreadCount) || 1;
        } catch (_) {}
        
        const dataObj = Object.keys(message.data || {}).length > 0 ? message.data : { url: '/dashboard' };

        const payload = JSON.stringify({
            title: message.title || 'hlynk Alert',
            body: message.body,
            icon: message.icon || '/logo.png',
            sound: message.sound || '/assets/tone/loud.wav',
            type: message.type || 'info',
            unreadCount,
            data: dataObj
        });

        await Promise.all(subs.map(async (sub) => {
            const pushSubscription = {
                endpoint: sub.endpoint,
                keys: {
                    p256dh: sub.p256dh,
                    auth: sub.auth
                }
            };

            try {
                await webPush.sendNotification(pushSubscription, payload);
            } catch (err) {
                console.error(`sendPushToTenant worker error for ${sub.endpoint}:`, err?.message || err);
                if (err.statusCode === 410 || err.statusCode === 404 || err.statusCode === 403) {
                    await db.query('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]);
                }
            }
        }));
    } catch (error) {
        console.error('sendPushToTenant Error:', error);
    }
};

// Utility to send push to all Super Admins
export const sendPushToAdmins = async (message) => {
    try {
        // Find subscriptions belonging to users with SUPER_ADMIN role
        const [subs] = await db.query(`
            SELECT DISTINCT ps.* 
            FROM push_subscriptions ps
            LEFT JOIN user u ON ps.userId = u.id
            WHERE u.role = 'SUPER_ADMIN'
               OR ps.tenantId IN (SELECT tenantId FROM user WHERE role = 'SUPER_ADMIN')
        `);
        
        if (subs.length === 0) return;

        // Query current unread notifications count for admins
        let unreadCount = 1;
        try {
            const [[countRes]] = await db.query(
                "SELECT COUNT(*) as unreadCount FROM notification n JOIN user u ON n.tenantId = u.tenantId WHERE u.role = 'SUPER_ADMIN' AND n.status = 0"
            );
            unreadCount = Number(countRes?.unreadCount) || 1;
        } catch (_) {}

        const dataObj = Object.keys(message.data || {}).length > 0 ? message.data : { url: '/admin/dashboard' };

        const payload = JSON.stringify({
            title: message.title || 'hlynk System Alert',
            body: message.body,
            icon: message.icon || '/logo.png',
            sound: message.sound || '/assets/tone/loud.wav',
            type: message.type || 'info',
            unreadCount,
            data: dataObj
        });

        await Promise.all(subs.map(async (sub) => {
            const pushSubscription = {
                endpoint: sub.endpoint,
                keys: {
                    p256dh: sub.p256dh,
                    auth: sub.auth
                }
            };

            try {
                await webPush.sendNotification(pushSubscription, payload);
            } catch (err) {
                console.error(`sendPushToAdmins worker error for ${sub.endpoint}:`, err?.message || err);
                if (err.statusCode === 410 || err.statusCode === 404 || err.statusCode === 403) {
                    await db.query('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]);
                }
            }
        }));
    } catch (error) {
        console.error('sendPushToAdmins Error:', error);
    }
};

/**
 * Utility to create a notification (DB + Push) for a specific tenant
 */
export const createNotification = async ({ tenantId, title, message, type = 'info', data = {}, referenceId = null, referenceType = null }) => {
  try {
    // 1. Insert into database (for in-app bell)
    // Try with referenceId/referenceType columns first, fall back to without
    try {
      await db.query(`
        INSERT INTO notification (id, tenantId, title, message, type, status, referenceId, referenceType, createdAt) 
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, NOW())
      `, [ulid(), tenantId, title, message, type, referenceId || null, referenceType || null]);
    } catch (colErr) {
      // Columns may not exist yet — fall back to legacy insert
      await db.query(`
        INSERT INTO notification (id, tenantId, title, message, type, status, createdAt) 
        VALUES (?, ?, ?, ?, ?, 0, NOW())
      `, [ulid(), tenantId, title, message, type]);
    }

    // 2. Send push notification (for OS-level tray)
    await sendPushToTenant(tenantId, { title, body: message, type, data });
    
    return true;
  } catch (err) {
    console.error('createNotification Error:', err);
    return false;
  }
};

/**
 * Utility to notify ALL Super Admins (DB + Push)
 */
export const createAdminNotification = async ({ title, message, type = 'system', data = {}, relatedTenantId = null }) => {
  try {
    // 1. Get all admin IDs
    const [admins] = await db.query("SELECT id, tenantId FROM user WHERE role = 'SUPER_ADMIN'");
    
    if (admins.length === 0) return false;

    // 2. Insert DB notifications for each admin
    await Promise.all(admins.map(admin => 
      db.query(`
        INSERT INTO notification (id, tenantId, title, message, type, status, createdAt, relatedTenantId) 
        VALUES (?, ?, ?, ?, ?, 0, NOW(), ?)
      `, [ulid(), admin.tenantId, title, message, type, relatedTenantId || null])
    ));

    // 3. Send OS-level push notifications to all admins
    await sendPushToAdmins({ title, body: message, type, data });

    return true;
  } catch (err) {
    console.error('createAdminNotification Error:', err);
    return false;
  }
};

/**
 * Shared helper to dispatch a broadcast (in-app + push + optional email) to a list of tenants & users.
 */
export const dispatchBroadcastTargets = async ({ targetTenants, emailTargets, title = '', greeting = undefined, message, type = 'info', sendEmail = true, backgroundThreshold = 30 }) => {
    const customTitle = title && String(title).trim() ? String(title).trim() : '';
    const notificationTitle = customTitle || 'hlynk Update';

    const seenEmails = new Set();
    const uniqueEmailTargets = (emailTargets || []).filter((u) => {
        const normalized = String(u.email || '').trim().toLowerCase();
        if (!normalized || !normalized.includes('@') || seenEmails.has(normalized)) return false;
        seenEmails.add(normalized);
        return true;
    });

    const inAppMessage = String(message || '').replace(/\{business\}/gi, 'your business');
    await Promise.allSettled(targetTenants.map(tenantId =>
        createNotification({ tenantId, title: notificationTitle, message: inAppMessage, type })
    ));

    const runEmailBlast = async () => {
        const results = await Promise.allSettled(
            uniqueEmailTargets.map((u) =>
                sendBroadcastEmail({
                    email: String(u.email).trim(),
                    name: u.name,
                    businessName: u.businessName,
                    title: customTitle,
                    greeting,
                    message,
                    type
                })
            )
        );
        let sent = 0;
        let failed = 0;
        let lastError = null;
        for (const r of results) {
            if (r.status === 'fulfilled' && r.value?.success) {
                sent++;
            } else {
                failed++;
                lastError = r.status === 'rejected'
                    ? r.reason?.message
                    : (r.value?.error || r.value?.reason || 'Send failed');
            }
        }
        console.log(`📣 [Broadcast] Email blast finished: ${sent}/${uniqueEmailTargets.length} sent, ${failed} failed${lastError ? ` (last error: ${lastError})` : ''}`);
        return { sent, failed, lastError };
    };

    if (sendEmail && backgroundThreshold > 0 && uniqueEmailTargets.length > backgroundThreshold) {
        runEmailBlast().catch((err) => console.error('Background broadcast blast error:', err));
        return {
            tenantsCount: targetTenants.length,
            emailsQueued: uniqueEmailTargets.length,
            emailsSent: 0,
            emailsFailed: 0,
            lastError: null,
            backgrounded: true,
        };
    }

    let emailsSent = 0;
    let emailsFailed = 0;
    let lastError = null;
    if (sendEmail && uniqueEmailTargets.length > 0) {
        const resBlast = await runEmailBlast();
        emailsSent = resBlast.sent;
        emailsFailed = resBlast.failed;
        lastError = resBlast.lastError;
    }

    return {
        tenantsCount: targetTenants.length,
        emailsQueued: uniqueEmailTargets.length,
        emailsSent,
        emailsFailed,
        lastError,
        backgrounded: false,
    };
};

/**
 * Send a platform-wide broadcast to all tenants and active provider emails (used by automated campaigns).
 */
export const sendBroadcastToAll = async ({ title, greeting = undefined, message, type = 'info', sendEmail = true }) => {
    const [tenants] = await db.query('SELECT id FROM tenant');
    const targetTenants = tenants.map(t => t.id);

    const [providers] = await db.query(`
        SELECT u.email, u.name, t.businessName
        FROM user u
        JOIN tenant t ON u.tenantId = t.id
        WHERE u.role = 'PROVIDER' AND u.isActive = 1 AND u.email IS NOT NULL AND u.email != ''
    `);

    return dispatchBroadcastTargets({
        targetTenants,
        emailTargets: providers,
        title,
        greeting,
        message,
        type,
        sendEmail,
        backgroundThreshold: 0, // await completion in background daemon
    });
};

/**
 * Super Admin Broadcast Controller
 */
export const broadcastNotification = async (req, res) => {
    try {
        const { target, emails, title, message, type = 'info', sendEmail = true } = req.body;
        
        // Safety check
        if (req.user.role !== 'SUPER_ADMIN') {
            return res.status(403).json({ success: false, message: 'Only Super Admins can broadcast notifications' });
        }

        if (!message || !String(message).trim()) {
            return res.status(400).json({ success: false, message: 'Message is required' });
        }

        const customTitle = title && String(title).trim() ? String(title).trim() : '';

        let targetTenants = [];
        let emailTargets = [];

        if (target === 'all') {
            const [tenants] = await db.query('SELECT id FROM tenant');
            targetTenants = tenants.map(t => t.id);

            const [providers] = await db.query(`
                SELECT u.email, u.name, t.businessName
                FROM user u
                JOIN tenant t ON u.tenantId = t.id
                WHERE u.role = 'PROVIDER' AND u.isActive = 1 AND u.email IS NOT NULL AND u.email != ''
            `);
            emailTargets = providers;
        } else if (target === 'specific') {
            const emailList = Array.isArray(emails) 
                ? emails 
                : emails.split(',').map(e => e.trim()).filter(e => e.includes('@'));

            if (emailList.length === 0) {
                return res.status(400).json({ success: false, message: 'Invalid or empty email list' });
            }

            const [users] = await db.query(`
                SELECT u.tenantId, u.email, u.name, t.businessName
                FROM user u
                LEFT JOIN tenant t ON u.tenantId = t.id
                WHERE u.email IN (?)
            `, [emailList]);

            targetTenants = [...new Set(users.map(u => u.tenantId).filter(id => id !== null))];
            emailTargets = users.filter(u => u.email && u.email.includes('@'));
        }

        if (targetTenants.length === 0 && emailTargets.length === 0) {
            return res.status(404).json({ success: false, message: 'No matching users found' });
        }

        const result = await dispatchBroadcastTargets({
            targetTenants,
            emailTargets,
            title: customTitle,
            message,
            type,
            sendEmail,
            backgroundThreshold: 30,
        });

        if (result.backgrounded) {
            return res.status(200).json({
                success: true,
                message: `Sent to ${result.tenantsCount} vendors; blasting ${result.emailsQueued} emails in background`,
                count: result.tenantsCount,
                emailsQueued: result.emailsQueued,
                emailsSent: 0,
                emailsFailed: 0
            });
        }

        res.status(200).json({ 
            success: true, 
            message: result.emailsFailed > 0
                ? `Sent to ${result.tenantsCount} vendors (${result.emailsSent}/${result.emailsQueued} emails delivered, ${result.emailsFailed} failed${result.lastError ? `: ${result.lastError}` : ''})`
                : `Successfully sent to ${result.tenantsCount} vendors (${result.emailsSent}/${result.emailsQueued} emails delivered)`,
            count: result.tenantsCount,
            emailsSent: result.emailsSent,
            emailsFailed: result.emailsFailed
        });
    } catch (error) {
        console.error('Broadcast Error:', error);
        res.status(500).json({ success: false, message: 'Internal server error during broadcast' });
    }
};

/**
 * Super Admin User Search (for suggestions)
 */
export const searchUsers = async (req, res) => {
    try {
        if (req.user.role !== 'SUPER_ADMIN') {
            return res.status(403).json({ success: false, message: 'Unauthorized' });
        }

        const { query = '' } = req.query;
        const cleanQuery = String(query).trim();

        let sql = `
            SELECT u.id, u.name, u.email, u.role, t.businessName
            FROM user u
            LEFT JOIN tenant t ON u.tenantId = t.id
            WHERE u.email IS NOT NULL AND u.email != ''
        `;
        const params = [];

        if (cleanQuery) {
            const like = `%${cleanQuery}%`;
            sql += ` AND (u.email LIKE ? OR u.name LIKE ? OR t.businessName LIKE ?)`;
            params.push(like, like, like);
        }

        sql += ` ORDER BY (u.role = 'PROVIDER') DESC, t.businessName ASC, u.name ASC LIMIT 200`;

        const [users] = await db.query(sql, params);

        res.status(200).json({ 
            success: true, 
            items: users 
        });
    } catch (error) {
        console.error('Search Users Error:', error);
        res.status(500).json({ success: false, message: 'Failed to search users' });
    }
};
