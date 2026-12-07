import axios from 'axios';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '../.env'), quiet: true });

import { redis, redisKeys } from './redis.js';
import { db } from '../dbms/mysql.js';
import { ulid } from 'ulid';
const params = JSON.parse(fs.readFileSync(path.join(__dirname, '../configs/params.json'), 'utf8'));

const MPESA_ENV = (process.env.MPESA_ENV || params.mpesa_env || 'sandbox').trim();
const BASE_URL = MPESA_ENV === 'production'
  ? 'https://api.safaricom.co.ke'
  : 'https://sandbox.safaricom.co.ke';

const CONSUMER_KEY = (process.env.MPESA_CONSUMER_KEY || params.mpesa_consumer_key || '').trim();
const CONSUMER_SECRET = (process.env.MPESA_CONSUMER_SECRET || params.mpesa_consumer_secret || '').trim();
const BUSINESS_SHORT_CODE = (process.env.MPESA_C2B_SHORTCODE || params.mpesa_c2b_shortcode || '').trim();
const PASSKEY = (process.env.MPESA_PASSKEY || params.mpesa_passkey || '').trim();

const BACKEND_URL = (process.env.BACKEND_URL || params.backend_url || '').replace(/\/$/, '');
const CALLBACK_URL = `${BACKEND_URL}/api/v1/payments/mpesa/callback`;

if (!BACKEND_URL || BACKEND_URL.includes('localhost')) {
  console.warn('[MPESA] WARNING: BACKEND_URL is set to localhost or empty. Safaricom callbacks will fail.');
}

// In-memory cache for fallback when redis is a mock or fails
const tokenCache = new Map();

async function getAccessToken(customCredentials = null) {
  const cacheKey = customCredentials
    ? `${redisKeys.mpesaToken}:${customCredentials.consumerKey}`
    : redisKeys.mpesaToken;

  // 1. Try in-memory fallback FIRST (Super Fast)
  const memoryCached = tokenCache.get(cacheKey);
  if (memoryCached && memoryCached.expiry > Date.now()) {
    return memoryCached.token;
  }

  // 2. Try Redis (Network call / Potential Delay)
  try {
    const cached = await redis.get(cacheKey);
    if (cached) return cached;
  } catch (redisErr) {
    console.warn('[MPESA] Redis Token Check Failed:', redisErr.message);
  }

  const key = customCredentials?.consumerKey || CONSUMER_KEY;
  const secret = customCredentials?.consumerSecret || CONSUMER_SECRET;
  const env = customCredentials?.env || MPESA_ENV;
  const url = env === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';

  const auth = Buffer.from(`${key}:${secret}`).toString('base64');
  try {
    console.log(`[MPESA] Auth Attempt | Env: ${env} | Key Prefix: ${key.substring(0, 4)}...`);
    const res = await axios.get(`${url}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: {
        Authorization: `Basic ${auth}`,
        'User-Agent': 'hlynk-api/1.0.0'
      },
      timeout: 15000 // 15 seconds timeout (reduced from 25)
    });
    const token = res.data.access_token;

    // Save to Redis
    await redis.setEx(cacheKey, 3300, token);

    // Save to in-memory fallback (valid for 50 minutes)
    tokenCache.set(cacheKey, {
      token,
      expiry: Date.now() + 50 * 60 * 1000
    });

    return token;
  } catch (error) {
    const errorMsg = error.response?.data?.errorMessage || error.response?.data?.message || error.message;
    console.error('[MPESA] Auth Error:', errorMsg);

    // Clear cache on auth failure so next attempt tries fresh
    await redis.del(cacheKey);
    tokenCache.delete(cacheKey);

    throw new Error(`M-Pesa Auth: ${errorMsg}`);
  }
}

export async function initiateStkPush(pushParams, customCredentials = null, metadata = {}) {
  const env = customCredentials?.env || MPESA_ENV;
  const key = customCredentials?.consumerKey || CONSUMER_KEY;
  const secret = customCredentials?.consumerSecret || CONSUMER_SECRET;
  const shortcode = customCredentials?.shortcode || BUSINESS_SHORT_CODE;
  const passkey = customCredentials?.passkey || PASSKEY;
  const url = env === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';

  if (env === 'production' && (!key || !secret)) {
    throw new Error('M-Pesa PRODUCTION credentials missing.');
  }

  // Simulation for dev
  if (params.env === 'development' && env === 'sandbox' && (!key || key.includes('placeholder'))) {
    console.warn('[MPESA] SIMULATING SUCCESS');
    return { MerchantRequestID: 'sim_123', CheckoutRequestID: 'sim_chk_123', ResponseDescription: 'Success' };
  }

  const token = await getAccessToken(customCredentials);
  const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

  let phone = pushParams.phone.replace(/[^0-9]/g, '');
  if (phone.startsWith('0')) phone = '254' + phone.slice(1);
  if (phone.startsWith('7') || phone.startsWith('1')) phone = '254' + phone;

  const body = {
    BusinessShortCode: shortcode,
    Password: password,
    Timestamp: timestamp,
    TransactionType: 'CustomerPayBillOnline',
    Amount: Math.round(pushParams.amount),
    PartyA: phone,
    PartyB: shortcode,
    PhoneNumber: phone,
    CallBackURL: CALLBACK_URL,
    AccountReference: pushParams.reference,
    TransactionDesc: `Payment for ${pushParams.reference}`
  };

  try {
    const res = await axios.post(`${url}/mpesa/stkpush/v1/processrequest`, body, {
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'hlynk-api/1.0.0'
      },
      timeout: 15000 // 15 seconds timeout (reduced from 30)
    });

    // Log the initiation
    await db.query(`
      INSERT INTO mpesalog (id, merchantRequestId, checkoutRequestId, phone, amount, reference, customerName, initiatorName, tenantName, tenantId, type, status, isRented, rawPayload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 2, ?, ?)
    `, [
      ulid(),
      res.data.MerchantRequestID,
      res.data.CheckoutRequestID,
      phone,
      pushParams.amount,
      pushParams.reference,
      metadata.customerName || null,
      metadata.initiatorName || null,
      metadata.tenantName || null,
      metadata.tenantId || null,
      metadata.isRented ? 1 : 0,
      JSON.stringify(res.data)
    ]);

    return res.data;
  } catch (error) {
    const errorMsg = error.response?.data?.errorMessage || error.response?.data?.message || error.message;
    console.error('[MPESA] Push Error:', errorMsg);

    // Log the failure
    await db.query(`
      INSERT INTO mpesalog (id, phone, amount, reference, customerName, initiatorName, tenantName, tenantId, type, status, isRented, resultDesc)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 4, ?, ?)
    `, [
      ulid(),
      pushParams.phone,
      pushParams.amount,
      pushParams.reference,
      metadata.customerName || null,
      metadata.initiatorName || null,
      metadata.tenantName || null,
      metadata.tenantId || null,
      metadata.isRented ? 1 : 0,
      errorMsg
    ]);

    throw new Error(error.response?.data?.errorMessage || 'M-Pesa STK Push failed.');
  }
}

export async function queryStkPush(checkoutRequestId) {
  if (params.env === 'development' && MPESA_ENV === 'sandbox' && (!CONSUMER_KEY || CONSUMER_KEY.includes('placeholder'))) {
    return { ResultCode: '0', ResultDesc: 'Simulated query success' };
  }

  const token = await getAccessToken();
  const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const password = Buffer.from(`${BUSINESS_SHORT_CODE}${PASSKEY}${timestamp}`).toString('base64');

  const body = {
    BusinessShortCode: BUSINESS_SHORT_CODE,
    Password: password,
    Timestamp: timestamp,
    CheckoutRequestID: checkoutRequestId
  };

  try {
    const res = await axios.post(`${BASE_URL}/mpesa/stkpushquery/v1/query`, body, {
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'hlynk-api/1.0.0'
      },
      timeout: 25000 // 25 seconds timeout
    });
    return res.data;
  } catch (error) {
    const data = error.response?.data || {};
    const msg = data.errorMessage || data.ResultDesc || error.message || 'Failed to query STK Push status.';
    const code = String(data.errorCode || data.ResultCode || '');

    // Daraja returns 500.001.1001 ("The transaction is being processed" / "still under processing") while awaiting PIN entry
    if (
      code === '500.001.1001' ||
      msg.toLowerCase().includes('being processed') ||
      msg.toLowerCase().includes('under processing')
    ) {
      return { ResultCode: 'PENDING', ResultDesc: 'Transaction is still being processed on M-Pesa.' };
    }

    const upstreamErr = new Error(msg);
    upstreamErr.isUpstreamTransient = true;
    throw upstreamErr;
  }
}
export async function initiateB2C(b2cParams) {
  const token = await getAccessToken();
  const url = MPESA_ENV === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';

  let phone = String(b2cParams.phone).replace(/[^0-9]/g, '');
  if (phone.startsWith('0')) phone = '254' + phone.slice(1);
  if (phone.startsWith('7') || phone.startsWith('1')) phone = '254' + phone;

  const body = {
    InitiatorName: b2cParams.initiatorName || process.env.MPESA_INITIATOR || 'api_initiator',
    SecurityCredential: b2cParams.securityCredential || process.env.MPESA_SECURITY_CREDENTIAL || 'placeholder',
    CommandID: b2cParams.commandId || 'BusinessPayment',
    Amount: Math.round(b2cParams.amount),
    PartyA: BUSINESS_SHORT_CODE,
    PartyB: phone,
    Remarks: b2cParams.remarks || 'hlynk Payout',
    QueueTimeOutURL: `${BACKEND_URL}/api/v1/payments/mpesa/b2c/timeout`,
    ResultURL: `${BACKEND_URL}/api/v1/payments/mpesa/b2c/result`,
    Occasion: b2cParams.occasion || 'Withdrawal'
  };

  const logId = ulid();

  try {
    const res = await axios.post(`${url}/mpesa/b2c/v1/paymentrequest`, body, {
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'hlynk-api/1.0.0'
      },
      timeout: 30000
    });

    // Log successful initiation
    await db.query(`
      INSERT INTO b2clog (id, conversationId, originatorConversationId, phone, amount, payoutId, tenantId, remarks, status, rawRequest, rawResponse)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2, ?, ?)
    `, [
      logId,
      res.data.ConversationID || null,
      res.data.OriginatorConversationID || null,
      phone,
      Math.round(b2cParams.amount),
      b2cParams.payoutId || null,
      b2cParams.tenantId || null,
      b2cParams.remarks || 'hlynk Payout',
      JSON.stringify(body),
      JSON.stringify(res.data)
    ]);

    console.log(`[MPESA-B2C] Initiated | LogID: ${logId} | ConvID: ${res.data.ConversationID} | Phone: ${phone} | Amount: ${Math.round(b2cParams.amount)}`);
    return { ...res.data, logId };
  } catch (error) {
    const msg = error.response?.data?.errorMessage || error.message;
    console.error('[MPESA-B2C] Error:', msg);

    // Log failed initiation
    await db.query(`
      INSERT INTO b2clog (id, phone, amount, payoutId, tenantId, remarks, status, resultDesc, rawRequest)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
    `, [
      logId, phone, Math.round(b2cParams.amount),
      b2cParams.payoutId || null, b2cParams.tenantId || null,
      b2cParams.remarks || 'hlynk Payout', msg, JSON.stringify(body)
    ]);

    throw new Error(msg);
  }
}
