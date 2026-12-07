import { db } from '../dbms/mysql.js';
import { initiateStkPush, queryStkPush } from '../utils/mpesa.js';
import { validateKenyanPhone } from '../utils/phone.js';
import { ulid } from 'ulid';
import { createAdminNotification } from './notifications.js';

export const PLAN_PRICES = {
  LITE: 4450, // Legacy Starter
  PLUS: 4450, // Starter
  MAX:  8200, // Business Pro
};

// export const PLAN_PRICES = {
//   LITE: 1, // Legacy Starter
//   PLUS: 1, // Starter
//   MAX:  1, // Business Pro
// };

export const HLYNK_SHARE_RATE = 0.75;
export const REFERRER_SHARE_RATE = 0.25;

// Legacy exports preserved only for backward compatibility if referenced elsewhere
export const REFERRAL_BONUSES = {
  PLUS: 1000,
  MAX: 2000
};
export const SECOND_RENEWAL_BONUSES = {
  PLUS: 1225,
  MAX: 2100
};

export const calculateReferrerSplit = (paidAmount) => {
  const gross = Math.max(0, Number(paidAmount || 0));
  const referrerShare = Math.round(gross * REFERRER_SHARE_RATE);
  const hlynkShare = Math.max(0, gross - referrerShare);
  return { gross, referrerShare, hlynkShare, referrerRate: REFERRER_SHARE_RATE, hlynkRate: HLYNK_SHARE_RATE };
};

export const recordReferralCommission = async ({
  connection = db,
  tenantId,
  paymentId,
  paidAmount,
  plan
}) => {
  const amountNum = Number(paidAmount || 0);
  if (!(amountNum > 0)) return null;

  // Idempotency: do not create duplicate referral payouts for the same payment sourceId
  if (paymentId) {
    const [existingPayout] = await connection.query(
      `SELECT id FROM payout WHERE sourceId = ? AND type = 'REFERRAL' LIMIT 1`,
      [paymentId]
    );
    if (existingPayout.length > 0) return existingPayout[0];
  }

  const [tenantRows] = await connection.query(
    `SELECT businessName, referredById FROM tenant WHERE id = ? LIMIT 1`,
    [tenantId]
  );
  const tenantName = tenantRows[0]?.businessName || 'New Shop';
  const referredById = tenantRows[0]?.referredById;
  if (!referredById) return null;

  // Anti-fraud: block self-referrals (same tenant or same email)
  const [refOwners] = await connection.query(
    `SELECT id, tenantId, email, phone FROM user WHERE id = ? OR tenantId = ? LIMIT 1`,
    [referredById, referredById]
  );
  const [subOwners] = await connection.query(
    `SELECT id, tenantId, email, phone FROM user WHERE tenantId = ? ORDER BY createdAt ASC LIMIT 1`,
    [tenantId]
  );

  const refOwner = refOwners[0];
  const subOwner = subOwners[0];
  const isSelfReferral =
    !refOwner ||
    refOwner.tenantId === tenantId ||
    (subOwner && refOwner.email && subOwner.email && refOwner.email.toLowerCase() === subOwner.email.toLowerCase());

  if (isSelfReferral) {
    console.warn(`[REFERRAL] Skipped self-referral payout for tenant ${tenantId}`);
    return null;
  }

  const { referrerShare, hlynkShare } = calculateReferrerSplit(amountNum);
  if (!(referrerShare > 0)) return null;

  const displayPlanName = getPlanDisplayName(plan);
  const payoutId = ulid();
  const payoutNote = `25% referral cut on KES ${amountNum.toLocaleString()} (hlynk 75%: KES ${hlynkShare.toLocaleString()}) — ${displayPlanName} (${tenantName})`;

  await connection.query(`
    INSERT INTO payout (id, tenantId, amount, status, type, refereeId, sourceId, message, createdAt)
    VALUES (?, ?, ?, 'PENDING', 'REFERRAL', ?, ?, ?, NOW())
  `, [
    payoutId,
    tenantId,
    referrerShare,
    referredById,
    paymentId,
    payoutNote
  ]);

  console.log(`[REFERRAL] 25% Payout ${payoutId} logged for ${referredById} (Client Paid: ${amountNum}, Referrer 25%: ${referrerShare}, hlynk 75%: ${hlynkShare})`);
  return { payoutId, referrerShare, hlynkShare };
};

export const getPlanDisplayName = (plan) => {
  const code = String(plan || '').toUpperCase();
  if (code === 'MAX') return 'Business Pro';
  if (code === 'PLUS' || code === 'LITE') return 'Starter';
  if (code === 'TRIAL') return 'Free Trial';
  return code || 'Tailored';
};

export const calculateSubscriptionCycle = (monthlyRate, months = 1) => {
  const normalizedMonths = Math.max(1, parseInt(months, 10) || 1);
  const daysToReward =
    normalizedMonths === 6 ? 180 : normalizedMonths === 12 ? 365 : normalizedMonths * 30;
  const discountMultiplier =
    normalizedMonths === 6 ? 0.95 : normalizedMonths === 12 ? 0.9 : 1;
  const finalAmount = Math.round(Number(monthlyRate || 0) * normalizedMonths * discountMultiplier);
  return { months: normalizedMonths, daysToReward, finalAmount };
};

export const getMySubscription = async (req, res) => {
  const { tenantId } = req.user;
  try {
    const [subs] = await db.query(`SELECT * FROM subscription WHERE tenantId = ? LIMIT 1`, [tenantId]);
    return res.json({ success: true, data: subs.length > 0 ? subs[0] : null });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch subscription' });
  }
};

export const getBillingHistory = async (req, res) => {
  const { tenantId } = req.user;
  const { page = 1, limit = 10, status, plan } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  try {
    let query = `
      SELECT p.*, (SELECT rawPayload FROM mpesalog l WHERE l.checkoutRequestId = p.mpesaRequestId ORDER BY type DESC, createdAt DESC LIMIT 1) as rawPayload
      FROM payment p
      WHERE p.tenantId = ? AND p.transactionType = 'SUBSCRIPTION'
    `;
    const queryParams = [tenantId];

    if (status) {
      query += ` AND p.status = ?`;
      queryParams.push(status);
    }
    if (plan) {
      query += ` AND p.plan = ?`;
      queryParams.push(plan);
    }

    query += ` ORDER BY p.createdAt DESC LIMIT ? OFFSET ?`;
    queryParams.push(Number(limit), offset);

    const [payments] = await db.query(query, queryParams);

    let countQuery = `SELECT COUNT(*) as total FROM payment WHERE tenantId = ? AND transactionType = 'SUBSCRIPTION'`;
    const countParams = [tenantId];
    if (status) { countQuery += ` AND status = ?`; countParams.push(status); }
    if (plan) { countQuery += ` AND plan = ?`; countParams.push(plan); }

    const [countRes] = await db.query(countQuery, countParams);
    const total = countRes[0].total;

    return res.json({
      success: true,
      data: {
        payments,
        pagination: {
          total,
          page: Number(page),
          limit: Number(limit),
          totalPages: Math.ceil(total / Number(limit))
        }
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to fetch billing history' });
  }
};

export const dispatchSubscriptionStkPush = async ({
  tenantId,
  phone,
  amount,
  plan,
  reference,
  meta,
  customerName,
  initiatorName
}) => {
  const phoneCheck = validateKenyanPhone(phone);
  if (!phoneCheck.isValid) {
    const err = new Error(phoneCheck.error || 'A valid 10-digit Kenyan phone number (07xx or 01xx) is required.');
    err.statusCode = 400;
    throw err;
  }

  const normalizedPhone = phoneCheck.normalized;
  const roundedAmount = Math.round(Number(amount));
  if (!(roundedAmount > 0)) {
    const err = new Error('A valid positive amount is required for M-Pesa payment.');
    err.statusCode = 400;
    throw err;
  }

  const paymentId = ulid();
  await db.query(`
    INSERT INTO payment (id, tenantId, amount, phone, plan, status, reference, transactionType, createdAt, meta) 
    VALUES (?, ?, ?, ?, ?, 2, ?, 'SUBSCRIPTION', NOW(), ?)
  `, [paymentId, tenantId, roundedAmount, normalizedPhone, plan, reference, JSON.stringify(meta || {})]);

  const [tenants] = await db.query(`SELECT businessName FROM tenant WHERE id = ?`, [tenantId]);
  const tenantName = tenants[0]?.businessName || 'Tenant';

  try {
    const result = await initiateStkPush(
      { phone: normalizedPhone, amount: roundedAmount, reference },
      null,
      {
        customerName: customerName || tenantName,
        initiatorName: initiatorName || customerName || 'System',
        tenantName,
        tenantId
      }
    );

    if (result.CheckoutRequestID) {
      await db.query(`UPDATE payment SET mpesaRequestId = ? WHERE id = ?`, [result.CheckoutRequestID, paymentId]);
    }

    return {
      paymentId,
      checkoutRequestId: result.CheckoutRequestID || null,
      phone: normalizedPhone,
      amount: roundedAmount
    };
  } catch (pushErr) {
    await db.query(`UPDATE payment SET status = 4, message = ?, updatedAt = NOW() WHERE id = ?`, [
      pushErr.message || 'STK Push failed to initiate',
      paymentId
    ]).catch(() => {});
    throw pushErr;
  }
};

export const initiateRenewal = async (req, res) => {
  const { tenantId } = req.user;
  const { phone, months = 1, plan } = req.body;
  const targetPhone = phone || req.user.phone;

  if (!targetPhone) {
    return res.status(400).json({ success: false, message: 'An M-Pesa phone number is required' });
  }

  try {
    const limit = process.env.NODE_ENV === 'development' ? 7 : 5;
    const [recentPayments] = await db.query(`SELECT COUNT(*) as cnt FROM payment WHERE tenantId = ? AND createdAt > DATE_SUB(NOW(), INTERVAL 1 HOUR)`, [tenantId]);
    if (recentPayments[0].cnt >= limit) {
      return res.status(429).json({ success: false, message: `Too many payment attempts (${recentPayments[0].cnt}/${limit}). Please wait before trying again.` });
    }

    const [subs] = await db.query(`SELECT * FROM subscription WHERE tenantId = ? LIMIT 1`, [tenantId]);
    if (subs.length === 0) return res.status(404).json({ success: false, message: 'Subscription not found' });

    const sub = subs[0];
    const agreedMonthlyRate = sub.customMonthlyPrice != null ? Number(sub.customMonthlyPrice) : 0;
    if (!(agreedMonthlyRate > 0)) {
      return res.status(400).json({
        success: false,
        message: 'Your account uses tailored billing. Please submit your M-Pesa confirmation code or contact our team to complete renewal.'
      });
    }

    const requestedPlan = plan ? String(plan).toUpperCase() : null;
    const currentPlan = ['PLUS', 'MAX'].includes(String(sub.planName || '').toUpperCase())
      ? String(sub.planName).toUpperCase()
      : 'MAX';
    const planToRenew = requestedPlan && ['PLUS', 'MAX'].includes(requestedPlan) ? requestedPlan : currentPlan;

    const { months: normMonths, daysToReward, finalAmount } = calculateSubscriptionCycle(agreedMonthlyRate, months);
    const reference = `SUB${tenantId.slice(-4).toUpperCase()}${Date.now().toString().slice(-5)}`;

    const pushRes = await dispatchSubscriptionStkPush({
      tenantId,
      phone: targetPhone,
      amount: finalAmount,
      plan: planToRenew,
      reference,
      meta: { months: normMonths, daysToReward },
      customerName: req.user.name,
      initiatorName: req.user.name
    });

    return res.json({
      success: true,
      data: {
        ...pushRes,
        daysToReward,
        message: `STK Push sent to ${pushRes.phone} for KES ${pushRes.amount.toLocaleString()}. Enter your PIN to complete!`
      }
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

export const changePlan = async (req, res) => {
  const { tenantId } = req.user;
  const { plan: rawPlan, phone, months = 1 } = req.body;
  const newPlan = String(rawPlan || '').toUpperCase();
  const targetPhone = phone || req.user.phone;

  if (!['PLUS', 'MAX'].includes(newPlan)) return res.status(400).json({ success: false, message: 'Invalid plan' });
  if (!targetPhone) return res.status(400).json({ success: false, message: 'An M-Pesa phone number is required' });

  try {
    const limit = process.env.NODE_ENV === 'development' ? 50 : 5;
    const [recentPayments] = await db.query(`SELECT COUNT(*) as cnt FROM payment WHERE tenantId = ? AND createdAt > DATE_SUB(NOW(), INTERVAL 1 HOUR)`, [tenantId]);
    if (recentPayments[0].cnt >= limit) {
      return res.status(429).json({ success: false, message: `Too many payment attempts (${recentPayments[0].cnt}/${limit}). Please wait before trying again.` });
    }

    const [subs] = await db.query(`SELECT * FROM subscription WHERE tenantId = ? LIMIT 1`, [tenantId]);
    const sub = subs[0];
    const agreedMonthlyRate = sub?.customMonthlyPrice != null ? Number(sub.customMonthlyPrice) : 0;
    const isSameAgreedTier = String(sub?.planName || '').toUpperCase() === newPlan;

    if (!(agreedMonthlyRate > 0 && isSameAgreedTier)) {
      return res.status(400).json({
        success: false,
        message: 'Plan changes are tailored to your business scale. Contact our team or submit your M-Pesa confirmation code to switch immediately.'
      });
    }

    const { months: normMonths, daysToReward, finalAmount } = calculateSubscriptionCycle(agreedMonthlyRate, months);
    const reference = `SUB${tenantId.slice(-4).toUpperCase()}${Date.now().toString().slice(-5)}`;

    const pushRes = await dispatchSubscriptionStkPush({
      tenantId,
      phone: targetPhone,
      amount: finalAmount,
      plan: newPlan,
      reference,
      meta: { months: normMonths, daysToReward },
      customerName: req.user.name,
      initiatorName: req.user.name
    });

    return res.json({
      success: true,
      data: {
        ...pushRes,
        daysToReward,
        message: `STK Push sent to ${pushRes.phone} for KES ${pushRes.amount.toLocaleString()}.`
      }
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

export const handlePaymentCallback = async (reference, transactionId, success, message = null) => {
  const [payments] = await db.query(`SELECT * FROM payment WHERE reference = ? LIMIT 1`, [reference]);
  if (payments.length === 0) return;
  const payment = payments[0];

  if (success) {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      console.log(`[SUBSCRIPTION CALLBACK] Processing ${reference} (Success: ${success})`);

      await connection.query(`UPDATE payment SET status = 0, mpesaReceipt = ?, message = ? WHERE id = ?`, [transactionId, message || 'Success', payment.id]);

      const [subs] = await connection.query(`SELECT * FROM subscription WHERE tenantId = ? LIMIT 1 FOR UPDATE`, [payment.tenantId]);

      if (subs.length > 0) {
        const sub = subs[0];

        // Parse custom reward days from meta
        let daysToReward = 30;
        let monthsLabel = 'another 30 days';
        try {
          if (payment.meta) {
            const meta = typeof payment.meta === 'string' ? JSON.parse(payment.meta) : payment.meta;
            if (meta.daysToReward) {
              daysToReward = Number(meta.daysToReward);
              monthsLabel = `${daysToReward} days`;
            }
          }
        } catch (e) {
          console.error('[META PARSE ERROR]', e);
        }

        const isNewPlan = sub.planName !== payment.plan;
        const actionLabel = isNewPlan ? 'Plan Change' : 'Subscription Renewal';
        const notificationTitle = isNewPlan ? 'Plan Activated!' : 'Subscription Renewed!';
        const displayPlanName = getPlanDisplayName(payment.plan);
        const notificationMsg = isNewPlan
          ? `Your switch to the ${displayPlanName} plan was successful. ${daysToReward} service days added.`
          : `Your ${displayPlanName} subscription has been extended for ${monthsLabel}.`;

        // Calculate New End Date (extends remaining active time)
        const currentEnd = sub.endDate ? new Date(sub.endDate) : new Date();
        const baseDate = currentEnd > new Date() ? currentEnd : new Date();
        const newEnd = new Date(baseDate);
        newEnd.setDate(newEnd.getDate() + daysToReward);

        await connection.query(`
          UPDATE subscription 
          SET planName = ?, status = 0, isTrial = 0, endDate = ?, startDate = COALESCE(startDate, NOW()), updatedAt = NOW() 
          WHERE id = ?
        `, [payment.plan, newEnd, sub.id]);

        // 3. UPDATE TENANT STATE (Clear trial flags)
        await connection.query(`UPDATE tenant SET isTrial = 0, updatedAt = NOW() WHERE id = ?`, [payment.tenantId]);

        // 4. ACTIVITY LOG
        const channel = String(reference || '').startsWith('SUB-MAN-') ? 'Manual M-Pesa (Verified)' : 'M-Pesa';
        await connection.query(`
          INSERT INTO activitylog (id, tenantId, action, logName, details, createdAt) 
          VALUES (?, ?, ?, 'Billing', ?, NOW())
        `, [ulid(), payment.tenantId, actionLabel, `${actionLabel} to ${payment.plan} via ${channel} (${transactionId}) — +${daysToReward} days`]);

        // 5. SYSTEM NOTIFICATION
        await connection.query(`
          INSERT INTO notification (id, tenantId, title, message, type, status, createdAt) 
          VALUES (?, ?, ?, ?, 'success', 0, NOW())
        `, [ulid(), payment.tenantId, notificationTitle, notificationMsg]);

        // 6. Notify Admins & Record 75% / 25% Referral Commission
        const [tenantRows] = await connection.query(`SELECT businessName FROM tenant WHERE id = ?`, [payment.tenantId]);
        const tenantName = tenantRows[0]?.businessName || 'Vendor';

        await createAdminNotification({
          title: '💰 Subscription Payment Confirmed',
          message: `${tenantName} payment of KES ${Number(payment.amount || 0).toLocaleString()} for ${displayPlanName} (+${daysToReward} days) is settled.`,
          type: 'success'
        });

        await recordReferralCommission({
          connection,
          tenantId: payment.tenantId,
          paymentId: payment.id,
          paidAmount: payment.amount,
          plan: payment.plan
        });
      }

      await connection.commit();
    } catch (e) {
      await connection.rollback();
      console.error('Failed to handle payment success transaction', e);
    } finally {
      connection.release();
    }
  } else {
    const status = message?.toLowerCase().includes('cancel') ? 3 : 1;
    await db.query(`UPDATE payment SET status = ?, message = ? WHERE id = ?`, [status, message || 'Failed', payment.id]);
  }
};

const recentStkQueryTimestamps = new Map();

export const resolveStkPaymentVerification = async (payment) => {
  // Always inspect latest DB row first in case callback just finalized it
  const [freshRows] = await db.query(`SELECT * FROM payment WHERE id = ? LIMIT 1`, [payment.id]);
  const latestPayment = freshRows[0] || payment;
  if (latestPayment.status !== 2) return latestPayment;

  const checkoutRequestId = latestPayment.mpesaRequestId;
  if (!checkoutRequestId) {
    return {
      ...latestPayment,
      message: latestPayment.reference?.startsWith('SUB-MAN-')
        ? 'Manual payment is awaiting admin verification.'
        : 'Payment is still awaiting confirmation.'
    };
  }

  // Check if M-Pesa callback already landed in mpesalog
  const [cbLogs] = await db.query(
    `SELECT status, resultCode, resultDesc FROM mpesalog WHERE checkoutRequestId = ? AND type = 1 ORDER BY createdAt DESC LIMIT 1`,
    [checkoutRequestId]
  );
  if (cbLogs.length > 0) {
    const cb = cbLogs[0];
    if (String(cb.resultCode) === '0') {
      await handlePaymentCallback(latestPayment.reference, checkoutRequestId, true, cb.resultDesc || 'Success');
      return { ...latestPayment, status: 0, message: cb.resultDesc || 'Success' };
    }
    if (cb.resultCode !== null && String(cb.resultCode) !== '0') {
      const failStatus = String(cb.resultCode) === '1032' ? 3 : 1;
      await db.query(`UPDATE payment SET status = ?, message = ?, updatedAt = NOW() WHERE id = ?`, [failStatus, cb.resultDesc || 'Failed', latestPayment.id]);
      return { ...latestPayment, status: failStatus, message: cb.resultDesc || 'Failed' };
    }
  }

  // Throttle repeated Daraja STK Query calls per checkoutRequestId (min 8s gap) to prevent 429 rate limits
  const nowMs = Date.now();
  const lastQueriedAt = recentStkQueryTimestamps.get(checkoutRequestId) || 0;
  if (nowMs - lastQueriedAt < 8000) {
    return {
      ...latestPayment,
      message: 'Waiting for M-Pesa PIN confirmation…'
    };
  }
  recentStkQueryTimestamps.set(checkoutRequestId, nowMs);

  let result;
  try {
    result = await queryStkPush(checkoutRequestId);
  } catch (queryErr) {
    console.warn(`[STK-QUERY] Transient query error for ${latestPayment.id}:`, queryErr.message);
    return {
      ...latestPayment,
      transientQueryError: true,
      message: 'Awaiting M-Pesa confirmation. Try again in a few seconds.'
    };
  }

  const message = result.ResultDesc || (result.ResultCode == '0' ? 'Success' : 'Transaction pending');
  const code = String(result.ResultCode || '');

  if (code === '0') {
    await handlePaymentCallback(latestPayment.reference, checkoutRequestId, true, message);
    return { ...latestPayment, status: 0, message, result };
  }

  // Handle all Safaricom terminal failure codes (1032 Cancel, 1037/1038 Timeout/No response, 1 Balance, 2001 Wrong PIN, 1019 Expired, etc.)
  const isTerminalCode = /^\d+$/.test(code) && code !== '0';
  if (isTerminalCode) {
    const status = code === '1032' ? 3 : 1;
    await db.query(`UPDATE payment SET status = ?, message = ?, updatedAt = NOW() WHERE id = ?`, [status, message, latestPayment.id]);
    return { ...latestPayment, status, message, result };
  }

  return { ...latestPayment, message, result };
};

export const verifyPayment = async (req, res) => {
  const { tenantId } = req.user;
  const { paymentId } = req.params;

  try {
    const [payments] = await db.query(`SELECT * FROM payment WHERE id = ? AND tenantId = ? LIMIT 1`, [paymentId, tenantId]);
    if (payments.length === 0) return res.status(404).json({ success: false, message: 'Payment not found' });

    const data = await resolveStkPaymentVerification(payments[0]);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const submitManualPayment = async (req, res) => {
  const { tenantId } = req.user;
  const { planName, mpesaCode, amount, phone, months = 1 } = req.body;

  const cleanedCode = String(mpesaCode || '').trim().toUpperCase();
  const normalizedPlan = String(planName || '').toUpperCase();

  if (!cleanedCode || cleanedCode.length < 6 || !['PLUS', 'MAX'].includes(normalizedPlan)) {
    return res.status(400).json({ success: false, message: 'A valid M-Pesa Transaction Code and Plan are required' });
  }

  try {
    const [existing] = await db.query(`SELECT id FROM payment WHERE mpesaReceipt = ? LIMIT 1`, [cleanedCode]);
    if (existing.length > 0) {
      return res.status(409).json({ success: false, message: 'This transaction code has already been submitted' });
    }

    const [subs] = await db.query(`SELECT customMonthlyPrice FROM subscription WHERE tenantId = ? LIMIT 1`, [tenantId]);
    const agreedMonthlyRate = subs[0]?.customMonthlyPrice != null ? Number(subs[0].customMonthlyPrice) : 0;
    const { months: normMonths, daysToReward, finalAmount: computedAmount } = calculateSubscriptionCycle(agreedMonthlyRate, months);
    const recordedAmount = Number(amount) > 0 ? Number(amount) : computedAmount;

    const reference = `SUB-MAN-${tenantId.slice(-6).toUpperCase()}-${Date.now().toString().slice(-4)}`;
    const paymentId = ulid();

    await db.query(`
      INSERT INTO payment (id, tenantId, amount, phone, plan, status, reference, transactionType, mpesaReceipt, message, createdAt, meta) 
      VALUES (?, ?, ?, ?, ?, 2, ?, 'SUBSCRIPTION', ?, 'Manual submission awaiting verification', NOW(), ?)
    `, [
      paymentId,
      tenantId,
      recordedAmount,
      phone || req.user.phone || 'MANUAL',
      normalizedPlan,
      reference,
      cleanedCode,
      JSON.stringify({ months: normMonths, daysToReward, submittedBy: req.user.name, isManual: true })
    ]);

    // Fetch tenant name for the admin notification
    const [tenantRows] = await db.query(`SELECT businessName FROM tenant WHERE id = ?`, [tenantId]);
    const tenantName = tenantRows[0]?.businessName || 'Tenant';

    // Notify Admins (DB + Push)
    await createAdminNotification({
      title: 'Manual Payment Submitted',
      message: `${tenantName} submitted M-Pesa code ${cleanedCode}${recordedAmount > 0 ? ` (KES ${recordedAmount.toLocaleString()})` : ''} for ${getPlanDisplayName(normalizedPlan)} (+${daysToReward} days).`,
      type: 'warning',
      relatedTenantId: tenantId,
      data: { url: '/admin/subscriptions' }
    });

    return res.json({
      success: true,
      data: {
        paymentId,
        daysToReward,
        message: 'Transaction code submitted! Our team will verify and activate your plan shortly.'
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to submit manual payment' });
  }
};

export const getMyPayouts = async (req, res) => {
  const { tenantId } = req.user;
  try {
    const PLATFORM_SHARE_RATE = 0.15;

    // 1. Get trial status
    const [subRows] = await db.query(`SELECT trialEndDate, status FROM subscription WHERE tenantId = ? LIMIT 1`, [tenantId]);
    const sub = subRows[0];
    const trialEnd = sub?.trialEndDate ? new Date(sub.trialEndDate) : null;

    // 2. Get all successful rented payments for this tenant
    // UNION catches: (a) properly-flagged records, and (b) mpesalog-confirmed records (historical bug guard)
    const [payments] = await db.query(`
      SELECT amount, createdAt, status, payoutStatus
      FROM payment
      WHERE tenantId = ? AND isRented = 1 AND status = 0

      UNION

      SELECT p.amount, p.createdAt, p.status, p.payoutStatus
      FROM payment p
      JOIN mpesalog ml ON ml.checkoutRequestId = p.mpesaRequestId
                      AND ml.type = 0
                      AND ml.isRented = 1
      WHERE p.tenantId = ?
        AND p.isRented = 0
        AND p.status = 0
        AND p.mpesaRequestId IS NOT NULL
    `, [tenantId, tenantId]);

    let pendingGross = 0;
    let settledGross = 0;
    let pendingNet = 0;
    let settledNet = 0;
    let totalTransactions = payments.length;

    const historyMap = {
      0: { payoutStatus: 0, grossAmount: 0, netAmount: 0, txCount: 0, periodStart: null, periodEnd: null },
      1: { payoutStatus: 1, grossAmount: 0, netAmount: 0, txCount: 0, periodStart: null, periodEnd: null }
    };

    for (const p of payments) {
      const created = new Date(p.createdAt);
      // If payment was made BEFORE or ON trial end date, rate is 0%. Otherwise 10%.
      const isTrialMatch = trialEnd && created <= trialEnd;
      const rate = isTrialMatch ? 0 : PLATFORM_SHARE_RATE;
      const amount = Number(p.amount);
      const net = amount * (1 - rate);

      if (p.payoutStatus === 0) {
        pendingGross += amount;
        pendingNet += net;
      } else {
        settledGross += amount;
        settledNet += net;
      }

      // Update history aggregation
      const h = historyMap[p.payoutStatus];
      h.grossAmount += amount;
      h.netAmount += net;
      h.txCount++;
      if (!h.periodStart || created < new Date(h.periodStart)) h.periodStart = p.createdAt;
      if (!h.periodEnd || created > new Date(h.periodEnd)) h.periodEnd = p.createdAt;
    }

    const history = Object.values(historyMap).filter(h => h.txCount > 0);

    return res.json({
      success: true,
      data: {
        summary: {
          pendingGross,
          pendingNet,
          settledGross,
          settledNet,
          totalTransactions,
          shareRate: PLATFORM_SHARE_RATE,
          isTrialActive: trialEnd && new Date() <= trialEnd
        },
        history
      }
    });
  } catch (err) {
    console.error('[MY-PAYOUTS] Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch payout data' });
  }
};

export const getMyReferrals = async (req, res) => {
  const { userId, tenantId } = req.user;
  try {
    const [rows] = await db.query(`
      SELECT 
        t.id as tenantId,
        t.businessName,
        t.createdAt as joinedAt,
        s.planName,
        s.status as subStatus,
        s.trialEndDate,
        s.customMonthlyPrice,
        (
          SELECT COALESCE(SUM(pay.amount), 0)
          FROM payment pay
          WHERE pay.tenantId = t.id AND pay.transactionType = 'SUBSCRIPTION' AND pay.status = 0
        ) as totalPaid,
        (
          SELECT JSON_ARRAYAGG(
            JSON_OBJECT(
              'id', p.id,
              'amount', p.amount,
              'status', p.status,
              'createdAt', p.createdAt
            )
          )
          FROM payout p
          WHERE (p.refereeId = ? OR p.refereeId IN (SELECT id FROM user WHERE tenantId = ?) OR p.refereeId = ?) AND p.tenantId = t.id
        ) as payouts
      FROM tenant t
      LEFT JOIN subscription s ON s.tenantId = t.id
      WHERE t.referredById = ?
         OR t.referredById IN (SELECT id FROM user WHERE tenantId = ?)
         OR t.referredById = ?
         OR UPPER(t.referredById) = (SELECT UPPER(referralCode) FROM tenant WHERE id = ? LIMIT 1)
      ORDER BY t.createdAt DESC
    `, [userId, tenantId, tenantId, userId, tenantId, tenantId, tenantId]);

    // Format the output
    const formatted = rows.map(r => {
      let payouts = [];
      try {
        payouts = typeof r.payouts === 'string' ? JSON.parse(r.payouts) : (r.payouts || []);
        if (!Array.isArray(payouts)) payouts = [];
        payouts = payouts.filter(Boolean);
        payouts.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      } catch (e) {
        payouts = [];
      }
      const monthlyRate = r.customMonthlyPrice != null ? Number(r.customMonthlyPrice) : null;
      const expectedCommission25 = monthlyRate && monthlyRate > 0 ? Math.round(monthlyRate * REFERRER_SHARE_RATE) : null;
      const totalEarned = payouts.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      return {
        ...r,
        customMonthlyPrice: monthlyRate,
        expectedCommission25,
        totalPaid: Number(r.totalPaid || 0),
        totalEarned,
        payouts
      };
    });

    return res.json({ success: true, data: formatted });
  } catch (err) {
    console.error('[GET-MY-REFERRALS] Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch referrals' });
  }
};
