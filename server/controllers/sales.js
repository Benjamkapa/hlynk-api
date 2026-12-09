import { db } from '../dbms/mysql.js';
import { ulid } from 'ulid';
import { initiateStkPush } from '../utils/mpesa.js';
import { initiateKcbStkPush } from '../utils/kcb.js';
import { decrypt } from '../utils/encryption.js';
import { pushSaleToEtims } from './etims.js';
import { sendPushToTenant, createAdminNotification } from './notifications.js';
import { sendSaleReceiptEmail } from '../utils/email.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const _params = JSON.parse(fs.readFileSync(path.join(__dirname, '../configs/params.json'), 'utf8'));
const SYSTEM_SHORTCODE = (process.env.MPESA_C2B_SHORTCODE || _params.mpesa_c2b_shortcode || '').trim();
const SYSTEM_CONSUMER_KEY = (process.env.MPESA_CONSUMER_KEY || _params.mpesa_consumer_key || '').trim();

export const listSales = async (req, res) => {
  const { tenantId } = req.user;
  const { search, date, limit = 50, page = 1, sortBy = 'createdAt', sortOrder = 'desc', status, customerId } = req.query;

  try {
    let whereQuery = 'WHERE s.tenantId = ?';
    const queryParams = [tenantId];

    if (customerId) {
      whereQuery += ' AND s.customerId = ?';
      queryParams.push(customerId);
    }

    // STAFF RESTRICTION: Staff only see their own sales
    if (req.user.role === 'STAFF') {
      whereQuery += ' AND s.userId = ?';
      queryParams.push(req.user.userId);
    }
    
    if (search) {
      whereQuery += ' AND (s.customerName LIKE ? OR s.paymentMethod LIKE ?)';
      queryParams.push(`%${search}%`, `%${search}%`);
    }

    if (date) {
      const [y, m, d] = date.split('-').map(Number);
      const start = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0) - 3 * 60 * 60 * 1000);
      const end = new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999) - 3 * 60 * 60 * 1000);
      whereQuery += ' AND s.createdAt >= ? AND s.createdAt <= ?';
      queryParams.push(start, end);
    }

    if (status) {
      whereQuery += ' AND s.status = ?';
      queryParams.push(status);
    }

    if (req.query.source) {
      whereQuery += ' AND IFNULL(s.source, \'In-Store\') = ?';
      queryParams.push(req.query.source);
    }

    const offset = (Number(page) - 1) * Number(limit);

    const [sales] = await db.query(`
      SELECT s.*, u.name as userName,
             (SELECT rawPayload FROM mpesalog l WHERE l.checkoutRequestId = s.mpesaRequestId ORDER BY type DESC, createdAt DESC LIMIT 1) as rawPayload
      FROM sale s
      LEFT JOIN user u ON s.userId = u.id
      ${whereQuery}
      ORDER BY s.${sortBy} ${sortOrder}
      LIMIT ? OFFSET ?
    `, [...queryParams, Number(limit), offset]);

    if (sales.length > 0) {
      const saleIds = sales.map((s) => s.id);
      const [items] = await db.query(`SELECT * FROM saleitem WHERE saleId IN (?)`, [saleIds]);
      
      const itemsBySale = items.reduce((acc, item) => {
        if (!acc[item.saleId]) acc[item.saleId] = [];
        acc[item.saleId].push(item);
        return acc;
      }, {});

      for (const sale of sales) {
        sale.items = itemsBySale[sale.id] || [];
        sale.user = sale.userName ? { name: sale.userName } : null;
      }
    }

    const [countRes] = await db.query(`SELECT COUNT(*) as total FROM sale s ${whereQuery}`, queryParams);
    const total = Number(countRes[0].total);
    const pages = Math.ceil(total / Number(limit));

    const response = { 
      success: true,
      items: sales,
      total,
      page: Number(page),
      pages,
      limit: Number(limit)
    };

    // Calculate filter-specific stats efficiently
    if (req.query.includeStats === 'true') {
      const [statsRes] = await db.query(`
        SELECT 
          IFNULL(SUM(totalAmount), 0) as totalAmount,
          COUNT(*) as transactions
        FROM sale s
        ${whereQuery} AND s.status = 0
      `, queryParams);

      const [sourceStatsRes] = await db.query(`
        SELECT 
          IFNULL(source, 'In-Store') as source,
          IFNULL(SUM(totalAmount), 0) as totalAmount,
          COUNT(*) as transactions
        FROM sale s
        ${whereQuery} AND s.status = 0
        GROUP BY IFNULL(source, 'In-Store')
      `, queryParams);

      const totalAmount = Number(statsRes[0].totalAmount || 0);
      const transactions = Number(statsRes[0].transactions || 0);
      const avgSale = transactions > 0 ? Math.round(totalAmount / transactions) : 0;

      response.stats = {
        totalToday: totalAmount,
        transactions,
        avgSale,
        bySource: sourceStatsRes
      };
    }

    return res.json(response);
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch sales' });
  }
};

const resolveProviderBrand = async (tenantId) => {
  const [[row]] = await db.query(
    `
      SELECT t.businessName, pr.photoUrl, pr.operationalSettings,
        (SELECT u.email FROM user u WHERE u.tenantId = t.id AND u.role = 'PROVIDER' AND u.email IS NOT NULL AND u.email != '' ORDER BY u.createdAt ASC LIMIT 1) AS providerEmail,
        (SELECT u.name FROM user u WHERE u.tenantId = t.id AND u.role = 'PROVIDER' AND u.email IS NOT NULL AND u.email != '' ORDER BY u.createdAt ASC LIMIT 1) AS providerOwnerName
      FROM tenant t
      LEFT JOIN provider pr ON pr.tenantId = t.id
      WHERE t.id = ?
      LIMIT 1
    `,
    [tenantId]
  );
  if (!row) return { businessName: 'hlynk Store', logoUrl: null, providerEmail: null, providerOwnerName: null };
  let logoUrl = null;
  if (row.operationalSettings) {
    try {
      const ops = typeof row.operationalSettings === 'string'
        ? JSON.parse(row.operationalSettings)
        : row.operationalSettings;
      logoUrl = ops?.logoUrl || null;
    } catch {
      // ignore invalid JSON
    }
  }
  if (!logoUrl && row.photoUrl) logoUrl = row.photoUrl;
  return {
    businessName: row.businessName || 'hlynk Store',
    logoUrl,
    providerEmail: row.providerEmail || null,
    providerOwnerName: row.providerOwnerName || null,
  };
};

export const dispatchSaleReceiptEmails = async ({ tenantId, saleId, overrideCustomerEmail = null }) => {
  try {
    const [[saleRow]] = await db.query(
      `
        SELECT s.*, cust.email AS customerEmail, u.name AS userName
        FROM sale s
        LEFT JOIN user cust ON cust.id = s.customerId
        LEFT JOIN user u ON u.id = s.userId
        WHERE s.id = ? AND s.tenantId = ?
        LIMIT 1
      `,
      [saleId, tenantId]
    );
    if (!saleRow) return;

    const [items] = await db.query(`SELECT * FROM saleitem WHERE saleId = ?`, [saleId]);
    saleRow.items = items;

    const brand = await resolveProviderBrand(tenantId);
    const cleanCustomerEmail = (overrideCustomerEmail || saleRow.customerEmail || '').trim();

    // if (brand.providerEmail) {
    //   await sendSaleReceiptEmail({
    //     email: brand.providerEmail,
    //     recipientName: brand.providerOwnerName || brand.businessName,
    //     businessName: brand.businessName,
    //     logoUrl: brand.logoUrl,
    //     sale: saleRow,
    //     isProviderCopy: true,
    //   }).catch((err) => console.error('[SALE-EMAIL-PROVIDER] Warning:', err.message));
    // }

    if (cleanCustomerEmail && cleanCustomerEmail.toLowerCase() !== String(brand.providerEmail || '').toLowerCase()) {
      await sendSaleReceiptEmail({
        email: cleanCustomerEmail,
        recipientName: saleRow.customerName || 'Customer',
        businessName: brand.businessName,
        logoUrl: brand.logoUrl,
        sale: saleRow,
        isProviderCopy: false,
      }).catch((err) => console.error('[SALE-EMAIL-CUSTOMER] Warning:', err.message));
    }
  } catch (err) {
    console.error('[DISPATCH-SALE-EMAILS] Error:', err.message);
  }
};

export const createSale = async (req, res) => {
  const { tenantId, userId } = req.user;
  let { items, totalAmount, paymentMethod, status, mpesaRequestId, customerId, customerName, customerPhone, customerEmail, source } = req.body;
  const cleanCustomerEmail = typeof customerEmail === 'string' && customerEmail.includes('@') ? customerEmail.trim() : null;
  const clientIp = req.ip;

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    // Auto-create or resolve customer if phone is provided but no customerId
    if (!customerId && customerPhone) {
      // 1. Check if this customer already exists for THIS tenant
      const [existing] = await connection.query(`SELECT id, name FROM user WHERE phone = ? AND tenantId = ? LIMIT 1`, [customerPhone, tenantId]);
      
      if (existing.length > 0) {
        customerId = existing[0].id;
        if (!customerName) customerName = existing[0].name;
      } else {
        // 2. Check if the user exists GLOBALLY (in another tenant or as a different role)
        const [globalExisting] = await connection.query(`SELECT id, name FROM user WHERE phone = ? LIMIT 1`, [customerPhone]);
        
        if (globalExisting.length > 0) {
          // Found them globally - reuse their ID to avoid duplicate entry error
          customerId = globalExisting[0].id;
          if (!customerName) customerName = globalExisting[0].name;
        } else {
          // 3. Truly new user - Create them
          customerId = ulid();
          await connection.query(
            `INSERT INTO user (id, tenantId, name, phone, email, role, passwordHash, phoneVerified, isActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 'CUSTOMER', '', 0, 1, NOW(), NOW())`,
            [customerId, tenantId, customerName || 'Walk-in Customer', customerPhone, cleanCustomerEmail]
          );
        }
      }
    }

    if (customerId && cleanCustomerEmail) {
      await connection.query(
        `UPDATE user SET email = COALESCE(NULLIF(email, ''), ?), updatedAt = NOW() WHERE id = ?`,
        [cleanCustomerEmail, customerId]
      ).catch(() => {});
    }

    const saleId = ulid();
    await connection.query(
      `INSERT INTO sale (id, tenantId, userId, customerId, customerName, totalAmount, paymentMethod, status, mpesaRequestId, source, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [saleId, tenantId, userId || null, customerId || null, customerName || null, totalAmount, paymentMethod || 'CASH', status !== undefined ? status : 0, mpesaRequestId || null, source || 'In-Store']
    );

    for (const item of items) {
      // Get current buying price if not provided from frontend
      let finalBuyingPrice = item.buyingPrice !== undefined ? item.buyingPrice : 0;
      if (item.productId && item.buyingPrice === undefined) {
          const [[prod]] = await connection.query(`SELECT buyingPrice, type FROM product WHERE id = ?`, [item.productId]);
          if (prod && prod.type !== 'SERVICE') {
              finalBuyingPrice = prod.buyingPrice;
          }
      }

      try {
        await connection.query(
          `INSERT INTO saleitem (id, saleId, productId, name, quantity, price, buyingPrice) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [ulid(), saleId, item.productId || null, item.name, item.quantity, item.price, finalBuyingPrice]
        );
      } catch (err) {
        if (err.code === 'ER_BAD_FIELD_ERROR' && err.message.includes('buyingPrice')) {
          console.warn('[SALES] buyingPrice column missing, recording sale without it');
          await connection.query(
            `INSERT INTO saleitem (id, saleId, productId, name, quantity, price) VALUES (?, ?, ?, ?, ?, ?)`,
            [ulid(), saleId, item.productId || null, item.name, item.quantity, item.price]
          );
        } else {
          throw err;
        }
      }

      // Update inventory (Physical Goods with trackStock only)
      if (item.productId) {
        await connection.query(
          `UPDATE product SET stockLevel = stockLevel - ? WHERE id = ? AND tenantId = ? AND type != 'SERVICE' AND IFNULL(trackStock, 0) = 1`,
          [item.quantity, item.productId, tenantId]
        );
        
        // Low Stock / Out of Stock Check (Skip for untracked / services)
        const [[prod]] = await connection.query(`
          SELECT p.name, p.stockLevel, p.type, pr.operationalSettings 
          FROM product p 
          JOIN provider pr ON p.tenantId = pr.tenantId 
          WHERE p.id = ? AND IFNULL(p.type, 'GOOD') != 'SERVICE' AND IFNULL(p.trackStock, 0) = 1
        `, [item.productId]);
        if (prod) {
          const ops = typeof prod.operationalSettings === 'string' ? JSON.parse(prod.operationalSettings) : prod.operationalSettings;
          const threshold = ops?.lowStockThreshold || 5;
          if (prod.stockLevel <= 0) {
            sendPushToTenant(tenantId, {
              title: 'Out of Stock Alert! 🚨',
              body: `"${prod.name}" is now out of stock following recent sales.`,
              data: { url: '/dashboard/products' }
            }).catch(e => console.error('[PUSH] Out of stock alert failed:', e.message));
          } else if (prod.stockLevel <= threshold) {
            sendPushToTenant(tenantId, {
              title: 'Low Stock Alert! ⚠️',
              body: `Only ${prod.stockLevel} left of "${prod.name}". Time to restock!`,
              data: { url: '/dashboard/products' }
            }).catch(e => console.error('[PUSH] Low stock alert failed:', e.message));
          }
        }
      }
    }

    // IF MPESA, Record in Master Payment Table
    if (paymentMethod && paymentMethod.startsWith('MPESA') || mpesaRequestId) {
      try {
        let isRented = 0;
        if (mpesaRequestId) {
          const [log] = await connection.query(`SELECT isRented FROM mpesalog WHERE checkoutRequestId = ? LIMIT 1`, [mpesaRequestId]);
          if (log.length > 0) isRented = log[0].isRented;
        }

        await connection.query(`
          INSERT INTO payment (id, tenantId, amount, status, reference, mpesaRequestId, transactionType, isRented, createdAt)
          VALUES (?, ?, ?, ?, ?, ?, 'SALE', ?, NOW())
        `, [ulid(), tenantId, totalAmount, status || 2, saleId, mpesaRequestId || null, isRented]);
      } catch (payErr) {
        console.error('[SALE-PAYMENT-LINK] Warning: Failed to link payment record:', payErr.message);
      }
    }

    // Activity Log
    try {
      await connection.query(`
        INSERT INTO activitylog (id, tenantId, userId, action, logName, details, ipAddress, actionId, createdAt) 
        VALUES (?, ?, ?, 'Sale recorded', 'Sale recorded', ?, ?, ?, NOW())
      `, [ulid(), tenantId, userId || null, `Sale of ${items.length} items for ${totalAmount}`, clientIp, `#sale-${saleId.slice(-6).toUpperCase()}`]);
      res.locals._activityLogged = true;
    } catch (logErr) {
      console.error('[SALE-ACTIVITY-LOG] Warning: Failed to record activity:', logErr.message);
    }

    await connection.commit();

    // ─── Real-Time Admin Web Push Notification ───
    if (status === 0 || status === undefined || status === null) {
      const cName = customerName || 'Walk-in Client';
      createAdminNotification({
        title: `💳 Client Purchase: KES ${Number(totalAmount).toLocaleString()}`,
        message: `${cName} purchased ${items.length} item(s) via ${paymentMethod || 'CASH'} (${source || 'Store'}).`,
        type: 'sale',
        relatedTenantId: tenantId,
        data: { url: '/admin/financials' }
      }).catch(aErr => console.error('[ADMIN-SALE-PUSH] Skipped:', aErr.message));
    }

    // ─── eTIMS Auto-Push & Receipt Email (fire-and-forget, never blocks the sale) ───
    // Only push immediately for completed sales (status=0 = paid).
    if (status === 0 || status === undefined || status === null) {
      setImmediate(() => {
        pushSaleToEtims(tenantId, saleId).catch(err =>
          console.error(`[eTIMS] Background push failed for sale ${saleId}:`, err.message)
        );
        dispatchSaleReceiptEmails({
          tenantId,
          saleId,
          overrideCustomerEmail: cleanCustomerEmail,
        }).catch(err =>
          console.error(`[SALE-EMAIL] Background receipt email failed for sale ${saleId}:`, err.message)
        );
      });
    }

    return res.json({ success: true, data: { saleId } });
  } catch (err) {
    await connection.rollback();
    return res.status(500).json({ success: false, message: err.message });
  } finally {
    connection.release();
  }
};

export const getSaleDetails = async (req, res) => {
  const { tenantId } = req.user;
  const { id } = req.params;
  try {
    const [sales] = await db.query(
      `
        SELECT s.*, u.name as userName, cust.email as customerEmail
        FROM sale s
        LEFT JOIN user u ON s.userId = u.id
        LEFT JOIN user cust ON s.customerId = cust.id
        WHERE s.id = ? AND s.tenantId = ?
      `,
      [id, tenantId]
    );
    if (sales.length === 0) return res.status(404).json({ success: false, message: 'Sale not found' });
    
    const sale = sales[0];
    const [items] = await db.query(`SELECT * FROM saleitem WHERE saleId = ?`, [id]);
    sale.items = items;
    const brand = await resolveProviderBrand(tenantId);
    sale.businessName = brand.businessName;
    sale.logoUrl = brand.logoUrl;
    sale.user = { name: sale.userName || 'Operator' };
    
    return res.json({ success: true, data: sale });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch sale details' });
  }
};

export const shareSaleReceiptEmail = async (req, res) => {
  const { tenantId } = req.user;
  const { id } = req.params;
  const targetEmail = String(req.body?.email || '').trim();

  if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
    return res.status(400).json({ success: false, message: 'Please provide a valid email address.' });
  }

  try {
    const [sales] = await db.query(
      `SELECT s.*, u.name as userName FROM sale s LEFT JOIN user u ON s.userId = u.id WHERE s.id = ? AND s.tenantId = ? LIMIT 1`,
      [id, tenantId]
    );
    if (sales.length === 0) {
      return res.status(404).json({ success: false, message: 'Sale not found' });
    }

    const sale = sales[0];
    const [items] = await db.query(`SELECT * FROM saleitem WHERE saleId = ?`, [id]);
    sale.items = items;
    const brand = await resolveProviderBrand(tenantId);

    const result = await sendSaleReceiptEmail({
      email: targetEmail,
      recipientName: sale.customerName || 'Customer',
      businessName: brand.businessName,
      logoUrl: brand.logoUrl,
      sale,
      isProviderCopy: false,
    });

    if (!result?.success) {
      return res.status(500).json({ success: false, message: result?.error || 'Failed to send receipt email' });
    }

    return res.json({ success: true, message: `Receipt sent to ${targetEmail}` });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || 'Failed to send receipt email' });
  }
};

export const voidSale = async (req, res) => {
  const { tenantId, userId, role } = req.user;
  const { id } = req.params;
  const { reason } = req.body;
  const clientIp = req.ip;

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    // Fetch the sale
    const [[sale]] = await connection.query(
      `SELECT * FROM sale WHERE id = ? AND tenantId = ?`,
      [id, tenantId]
    );

    if (!sale) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Sale not found' });
    }

    if (Number(sale.status) === 3) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: 'Sale is already voided' });
    }

    // Staff can only void their own sales
    if (role === 'STAFF' && sale.userId !== userId) {
      await connection.rollback();
      return res.status(403).json({ success: false, message: 'You can only void your own sales' });
    }

    // Mark sale as cancelled (status = 3)
    await connection.query(
      `UPDATE sale SET status = 3, updatedAt = NOW() WHERE id = ? AND tenantId = ?`,
      [id, tenantId]
    );

    // Restore stock for physical goods
    const [items] = await connection.query(`SELECT * FROM saleitem WHERE saleId = ?`, [id]);
    for (const item of items) {
      if (item.productId) {
        await connection.query(
          `UPDATE product SET stockLevel = stockLevel + ? WHERE id = ? AND tenantId = ? AND type != 'SERVICE' AND IFNULL(trackStock, 0) = 1`,
          [item.quantity, item.productId, tenantId]
        );
      }
    }

    // Activity log
    const voidReason = reason ? ` Reason: ${reason}` : '';
    try {
      await connection.query(
        `INSERT INTO activitylog (id, tenantId, userId, action, logName, details, ipAddress, actionId, createdAt)
         VALUES (?, ?, ?, 'Sale voided', 'Sale voided', ?, ?, ?, NOW())`,
        [
          ulid(), tenantId, userId || null,
          `Sale #${id.slice(-6).toUpperCase()} of KES ${sale.totalAmount} voided.${voidReason}`,
          clientIp,
          `#sale-${id.slice(-6).toUpperCase()}`
        ]
      );
    } catch (logErr) {
      console.error('[VOID-ACTIVITY-LOG] Warning:', logErr.message);
    }

    await connection.commit();
    return res.json({ success: true, message: 'Sale voided successfully' });
  } catch (err) {
    await connection.rollback();
    return res.status(500).json({ success: false, message: err.message });
  } finally {
    connection.release();
  }
};

export const vendorMpesaPush = async (req, res) => {
  const { tenantId } = req.user;
  const { phone, amount, reference } = req.body;

  try {
    const [[provider]] = await db.query(`SELECT operationalSettings FROM provider WHERE tenantId = ?`, [tenantId]);
    
    let customCredentials = null;
    if (provider?.operationalSettings) {
      const ops = typeof provider.operationalSettings === 'string' 
        ? JSON.parse(provider.operationalSettings) 
        : provider.operationalSettings;
      
      const env = ops.mpesa?.env || 'sandbox';
      const mpesa = ops.mpesa?.[env];

      if (mpesa && mpesa.consumerKey) {
        customCredentials = { ...mpesa, env };
        if (customCredentials.consumerKey && customCredentials.consumerKey.includes(':')) {
          customCredentials.consumerKey = decrypt(customCredentials.consumerKey);
        }
        if (customCredentials.consumerSecret && customCredentials.consumerSecret.includes(':')) {
          customCredentials.consumerSecret = decrypt(customCredentials.consumerSecret);
        }
        if (customCredentials.passkey && customCredentials.passkey.includes(':')) {
          customCredentials.passkey = decrypt(customCredentials.passkey);
        }
      }
    }

    // ──────────────────────────────────────────────────────────────────────
    // RENTED PAYBILL DETECTION
    // A provider is "renting" the system paybill if:
    //   a) They have no custom credentials configured, OR
    //   b) Their stored credentials match the system-level shortcode/consumerKey
    //      (i.e. the super-admin vendor account saved the platform's own keys)
    // ──────────────────────────────────────────────────────────────────────
    let isRented = false;
    if (!customCredentials || !customCredentials.consumerKey) {
      throw new Error('Please configure your M-Pesa Payment Gateway in Settings to accept STK push payments.');
    } else {
      // Check if they're using the system's own shortcode or consumer key
      const providerShortcode = (customCredentials.shortcode || '').trim();
      const providerKey = (customCredentials.consumerKey || '').trim();
      const shortcodeMatchesSystem = SYSTEM_SHORTCODE && providerShortcode === SYSTEM_SHORTCODE;
      const keyMatchesSystem = SYSTEM_CONSUMER_KEY && providerKey === SYSTEM_CONSUMER_KEY;

      if (shortcodeMatchesSystem || keyMatchesSystem) {
        throw new Error('Using the platform test credentials is not allowed for live sales. Refer to the documentation to get your own credentials.');
      }
    }

    const result = await initiateStkPush(
      { phone, amount, reference }, 
      isRented ? null : customCredentials,
      {
        customerName: req.body.customerName || 'Walk-in Customer',
        initiatorName: req.user.name || 'Staff',
        tenantName: provider.businessName || 'Business',
        tenantId: tenantId,
        isRented: isRented
      }
    );

    // CRITICAL: Link the request ID to the Sale immediately if saleId provided
    if (req.body.saleId && result.CheckoutRequestID) {
      try {
        await db.query(`UPDATE sale SET mpesaRequestId = ? WHERE id = ? AND tenantId = ?`, [result.CheckoutRequestID, req.body.saleId, tenantId]);
        await db.query(`UPDATE payment SET mpesaRequestId = ? WHERE reference = ? AND tenantId = ?`, [result.CheckoutRequestID, req.body.saleId, tenantId]);
        console.log(`[SALES-LINK] Linked CheckoutRequestID ${result.CheckoutRequestID} to Sale ${req.body.saleId}`);
      } catch (linkErr) {
        console.error('[SALES-LINK] Failed to link CheckoutRequestID:', linkErr.message);
      }
    }

    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[SALES] M-Pesa Push Error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const vendorKcbPush = async (req, res) => {
  const { tenantId } = req.user;
  const { phone, amount, reference } = req.body;

  try {
    const [[provider]] = await db.query(`SELECT businessName, operationalSettings FROM provider WHERE tenantId = ?`, [tenantId]);
    
    let customCredentials = null;
    if (provider?.operationalSettings) {
      const ops = typeof provider.operationalSettings === 'string' 
        ? JSON.parse(provider.operationalSettings) 
        : provider.operationalSettings;
      
      const env = ops.kcb?.env || 'sandbox';
      const kcb = ops.kcb?.[env];

      if (kcb && kcb.consumerKey) {
        customCredentials = { ...kcb, env };
        if (customCredentials.consumerKey && customCredentials.consumerKey.includes(':')) {
          customCredentials.consumerKey = decrypt(customCredentials.consumerKey);
        }
        if (customCredentials.consumerSecret && customCredentials.consumerSecret.includes(':')) {
          customCredentials.consumerSecret = decrypt(customCredentials.consumerSecret);
        }
      }
    }

    if (!customCredentials || !customCredentials.consumerKey) {
      throw new Error('KCB integration not configured for this workshop.');
    }

    const result = await initiateKcbStkPush(
      { phone, amount, reference }, 
      customCredentials,
      {
        customerName: req.body.customerName || 'Walk-in Customer',
        initiatorName: req.user.name || 'Staff',
        tenantName: provider.businessName || 'Business',
        tenantId: tenantId
      }
    );

    // Link the request ID to the Sale immediately if saleId provided
    if (req.body.saleId && result.CheckoutRequestID) {
      try {
        await db.query(`UPDATE sale SET mpesaRequestId = ? WHERE id = ? AND tenantId = ?`, [result.CheckoutRequestID, req.body.saleId, tenantId]);
        await db.query(`UPDATE payment SET mpesaRequestId = ? WHERE reference = ? AND tenantId = ?`, [result.CheckoutRequestID, req.body.saleId, tenantId]);
        console.log(`[KCB-LINK] Linked CheckoutRequestID ${result.CheckoutRequestID} to Sale ${req.body.saleId}`);
      } catch (linkErr) {
        console.error('[KCB-LINK] Failed to link CheckoutRequestID:', linkErr.message);
      }
    }

    return res.json({ success: true, data: result });
  } catch (err) {
    console.error('[SALES] KCB Push Error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};
