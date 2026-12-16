/**
 * KRA eTIMS OSCU Service (System-to-System Integration)
 * ======================================================
 * Standalone, reusable service for interacting with the KRA eTIMS API.
 * Supports both SANDBOX and PRODUCTION environments.
 *
 * Flow:
 *   1. Provider saves credentials (KRA PIN, Branch ID, Device Serial, API Key)
 *   2. On first use, call initDevice() to get a Communication Key from KRA
 *   3. On every sale, call submitInvoice() to push a KRA-compliant invoice
 *
 * Environments:
 *   Sandbox:    https://etims-api-sbx.kra.go.ke
 *   Production: https://etims-api.kra.go.ke
 */

import https from 'node:https';

const ETIMS_ENDPOINTS = {
  sandbox:    'https://etims-api-sbx.kra.go.ke',
  production: 'https://etims-api.kra.go.ke',
};

// KRA eTIMS API paths
const PATHS = {
  initDevice:     '/etims-api/selectInitOsdcInfo',
  submitInvoice:  '/etims-api/saveTrnsSalesOsdc',
};

/**
 * Format a Date to KRA's required format: YYYYMMDDHHmmss
 */
function formatKraDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    date.getFullYear() +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

/**
 * Low-level HTTP POST to the KRA eTIMS API.
 * Uses node:https with mTLS (.pfx) when pfxBuffer is provided; otherwise uses fetch.
 * @param {string} env  - 'sandbox' | 'production'
 * @param {string} path - API path
 * @param {object} body - JSON payload
 * @param {string|null} [cmcKey] - Communication Key (required after device init)
 * @param {{ pfxBuffer?: Buffer|null, certPassword?: string|null }} [tls] - Optional client certificate
 */
async function kraPost(env, path, body, cmcKey = null, tls = {}) {
  const baseUrl = ETIMS_ENDPOINTS[env] || ETIMS_ENDPOINTS.sandbox;
  const url = `${baseUrl}${path}`;
  const payloadStr = JSON.stringify(body);

  const headers = {
    'Content-Type': 'application/json',
    'Accept':       'application/json',
  };

  // Optional Level-1 Hlynk TIS Integrator token (GavaConnect / KRA developer portal)
  const integratorToken = process.env.ETIMS_INTEGRATOR_TOKEN;
  if (integratorToken) {
    headers['Authorization'] = `Bearer ${integratorToken}`;
  }

  // The communication key, once obtained, is sent as a header on every request
  if (cmcKey) {
    headers['cmcKey'] = cmcKey;
  }

  let statusCode = 0;
  let text = '';

  if (tls?.pfxBuffer) {
    const parsedUrl = new URL(url);
    ({ statusCode, text } = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || 443,
          path: parsedUrl.pathname + parsedUrl.search,
          method: 'POST',
          headers: {
            ...headers,
            'Content-Length': Buffer.byteLength(payloadStr),
          },
          pfx: tls.pfxBuffer,
          passphrase: tls.certPassword || undefined,
          timeout: 15000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode || 0,
              text: Buffer.concat(chunks).toString('utf8'),
            });
          });
        }
      );
      req.on('timeout', () => {
        req.destroy(new Error('KRA eTIMS request timed out after 15s'));
      });
      req.on('error', reject);
      req.write(payloadStr);
      req.end();
    }));
  } else {
    const response = await fetch(url, {
      method:  'POST',
      headers,
      body:    payloadStr,
      signal:  AbortSignal.timeout(15000),
    });
    statusCode = response.status;
    text = await response.text();
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`KRA returned non-JSON response (HTTP ${statusCode}): ${text.slice(0, 200)}`);
  }

  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(`KRA API error (HTTP ${statusCode}): ${data?.resultMsg || text}`);
  }

  return data;
}

/**
 * Step 1 — Device Initialization
 * Sends the provider's device info to KRA. On success, KRA returns a
 * Communication Key that must be stored and used for all future calls.
 *
 * @param {object} credentials
 * @param {string} credentials.kra_pin            - Taxpayer PIN (TIN)
 * @param {string} credentials.branch_id          - Branch ID (default '00')
 * @param {string} credentials.device_serial_number
 * @param {string} [credentials.env]              - 'sandbox' | 'production'
 * @returns {Promise<{ communicationKey: string, resultCd: string, resultMsg: string }>}
 */
export async function initDevice(credentials) {
  const { kra_pin, branch_id = '00', device_serial_number, cu_number = null, env = 'sandbox', pfxBuffer = null, certPassword = null } = credentials;

  if (!kra_pin || !device_serial_number) {
    throw new Error('KRA PIN and Device Serial Number are required for device initialization.');
  }

  const payload = {
    tin:      kra_pin,
    bhfId:    branch_id,
    dvcSrlNo: device_serial_number,
    ...(cu_number ? { dvcCuNo: cu_number } : {}),
  };

  const result = await kraPost(env, PATHS.initDevice, payload, null, { pfxBuffer, certPassword });

  // KRA returns resultCd '000' for success
  if (result.resultCd !== '000') {
    throw new Error(`KRA Device Init Failed [${result.resultCd}]: ${result.resultMsg || 'Unknown error'}`);
  }

  const communicationKey = result.data?.info?.cmcKey || result.cmcKey || result.data?.cmcKey;
  if (!communicationKey) {
    throw new Error('KRA did not return a Communication Key. Check your credentials.');
  }

  return {
    communicationKey,
    resultCd:  result.resultCd,
    resultMsg: result.resultMsg,
    rawData:   result.data,
  };
}

/**
 * Step 2 — Submit a Sales Invoice to KRA
 * Pushes a fully-structured invoice. On success, KRA returns a receipt number
 * and a QR code value for printing on the customer receipt.
 *
 * @param {object} credentials
 * @param {string} credentials.kra_pin
 * @param {string} credentials.branch_id
 * @param {string} credentials.communication_key
 * @param {string} [credentials.env]
 * @param {object} sale  - The sale object from hlynk's database
 * @param {string} sale.id
 * @param {number} sale.totalAmount
 * @param {string} [sale.customerName]
 * @param {string} [sale.paymentMethod]   - 'CASH', 'MPESA', etc.
 * @param {Array}  sale.items             - Array of { name, quantity, price }
 * @param {string} invoiceNumber          - Sequential invoice number (e.g. '1', '2', ...)
 * @returns {Promise<{ kraReceiptNumber: string, qrCode: string, resultCd: string }>}
 */
export async function submitInvoice(credentials, sale, invoiceNumber) {
  const {
    kra_pin,
    branch_id = '00',
    communication_key,
    env = 'sandbox',
    pfxBuffer = null,
    certPassword = null,
  } = credentials;

  if (!communication_key) {
    throw new Error('Communication Key missing. Device must be initialized first.');
  }

  const now = new Date();
  const totalAmount  = Number(sale.totalAmount) || 0;

  // KRA uses 16% standard VAT (VAT-inclusive pricing common in Kenya)
  // taxblAmt = taxable amount (before VAT)
  // taxAmt   = VAT amount
  // totAmt   = total (taxblAmt + taxAmt = totalAmount)
  const vatRate = 0.16;
  const taxblAmt = Math.round((totalAmount / (1 + vatRate)) * 100) / 100;
  const taxAmt   = Math.round((totalAmount - taxblAmt) * 100) / 100;

  // Map payment method to KRA payment type code
  const paymentTypeMap = {
    CASH:  'CASH',
    MPESA: 'MPESA',
    MPESA_STK: 'MPESA',
    CARD:  'CARD',
    CREDIT: 'CREDIT',
  };
  const pmtTyCd = paymentTypeMap[(sale.paymentMethod || 'CASH').toUpperCase()] || 'CASH';

  // Build line items
  const salesTrnsItems = (sale.items || []).map((item, idx) => {
    const itemTotal = Number(item.price) * Number(item.quantity);
    const itemTaxbl = Math.round((itemTotal / (1 + vatRate)) * 100) / 100;
    const itemTax   = Math.round((itemTotal - itemTaxbl) * 100) / 100;

    return {
      itemSeq:   idx + 1,
      itemCd:    item.productId || `ITEM${String(idx + 1).padStart(3, '0')}`,
      itemClsCd: '5020230000', // KRA general goods classification code
      itemNm:    (item.name || 'Item').slice(0, 50),
      bcd:       '',
      pkgUnt:    'EA',
      qty:       Number(item.quantity),
      prc:       Number(item.price),
      splyAmt:   itemTotal,
      dcRt:      0,
      dcAmt:     0,
      isrccCd:   '',
      isrccNm:   '',
      isrcRt:    0,
      isrcAmt:   0,
      taxTyCd:   'B',         // B = 16% VAT (standard Kenya VAT type)
      taxblAmt:  itemTaxbl,
      taxAmt:    itemTax,
      totAmt:    itemTotal,
    };
  });

  const payload = {
    tin:       kra_pin,
    bhfId:     branch_id,
    invcNo:    String(invoiceNumber),
    orgInvcNo: 0,
    cisInvcNo: String(invoiceNumber),

    // Transaction Date/Time
    salesDt:   formatKraDate(now).slice(0, 8), // YYYYMMDD
    stockRlsDt: null,

    // Customer info (walk-in customer if not registered)
    custTin:   null,
    custNm:    (sale.customerName || 'Walk-in Customer').slice(0, 100),
    rcptTyCd:  'S',   // S = Normal Sale
    pmtTyCd,
    salesSttsCd: '02', // Completed

    // Totals
    taxblAmtA: 0,
    taxblAmtB: taxblAmt,
    taxblAmtC: 0,
    taxblAmtD: 0,
    taxRtA:    0,
    taxRtB:    16,
    taxRtC:    0,
    taxRtD:    0,
    taxAmtA:   0,
    taxAmtB:   taxAmt,
    taxAmtC:   0,
    taxAmtD:   0,
    totTaxblAmt: taxblAmt,
    totTaxAmt:   taxAmt,
    totAmt:      totalAmount,

    // Remark
    remark:    `hlynk Sale #${String(sale.id).slice(-8).toUpperCase()}`,

    // Line items
    salesTrnsItems,
  };

  const result = await kraPost(env, PATHS.submitInvoice, payload, communication_key, { pfxBuffer, certPassword });

  if (result.resultCd !== '000') {
    throw new Error(`KRA Invoice Rejected [${result.resultCd}]: ${result.resultMsg || 'Unknown error'}`);
  }

  const info = result.data?.info || result.data || {};

  return {
    kraReceiptNumber: info.rcptNo    || info.invcNo    || String(invoiceNumber),
    qrCode:           info.qrCode   || info.intrlData  || '',
    signKey:          info.rcptSign || '',
    resultCd:         result.resultCd,
    resultMsg:        result.resultMsg,
    rawData:          result.data,
  };
}
