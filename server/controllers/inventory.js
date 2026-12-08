import { db } from '../dbms/mysql.js';
import { uploadFile, deleteFile } from '../utils/storage.js';
import { ulid } from 'ulid';

const getEatDateString = (d = new Date()) => {
  const eatDate = new Date(d.getTime() + 3 * 60 * 60 * 1000);
  return eatDate.toISOString().split('T')[0];
};

export const listProducts = async (req, res) => {
  const { tenantId } = req.user;
  const { search, category, limit = 50, page = 1, filter, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;
  
  let whereQuery = 'WHERE tenantId = ?';
  const queryParams = [tenantId];
  
  if (search) {
    whereQuery += ' AND (name LIKE ? OR sku LIKE ?)';
    queryParams.push(`%${search}%`, `%${search}%`);
  }

  if (category) {
    whereQuery += ' AND category = ?';
    queryParams.push(category);
  }

  const offset = (Number(page) - 1) * Number(limit);

  try {
    const [products] = await db.query(`
      SELECT * FROM product 
      ${whereQuery}
      ORDER BY ${sortBy} ${sortOrder}
      LIMIT ? OFFSET ?
    `, [...queryParams, Number(limit), offset]);

    const [countRes] = await db.query(`SELECT COUNT(*) as total FROM product ${whereQuery}`, queryParams);
    const total = Number(countRes[0].total);

    const response = {
      success: true,
      items: products,
      total,
      page: Number(page),
      limit: Number(limit),
      pages: Math.ceil(total / Number(limit))
    };

    // Only calculate expensive stats if specifically requested (e.g. for dashboard/management, not for POS search)
    if (req.query.includeStats === 'true') {
      const [[provider]] = await db.query(`SELECT operationalSettings FROM provider WHERE tenantId = ?`, [tenantId]);
      let ops = {};
      try {
        ops = typeof provider?.operationalSettings === 'string' ? JSON.parse(provider.operationalSettings || '{}') : (provider?.operationalSettings || {});
      } catch (_) {}
      const globalThreshold = Number(ops?.lowStockThreshold) || 5;

      const [totalItemsRes] = await db.query(`SELECT COUNT(*) as total FROM product WHERE tenantId = ? AND IFNULL(type, 'GOOD') != 'SERVICE'`, [tenantId]);
      const [lowStockRes] = await db.query(`SELECT COUNT(*) as total FROM product WHERE tenantId = ? AND IFNULL(type, 'GOOD') != 'SERVICE' AND stockLevel > 0 AND stockLevel <= IFNULL(minLevel, ?)`, [tenantId, globalThreshold]);
      const [totalValueRes] = await db.query(`SELECT SUM(buyingPrice * stockLevel) as total FROM product WHERE tenantId = ? AND IFNULL(type, 'GOOD') != 'SERVICE'`, [tenantId]);
      
      const todayStr = getEatDateString();
      const [expiringSoonRes] = await db.query(`
        SELECT COUNT(*) as total FROM product 
        WHERE tenantId = ? AND isPerishable = 1 AND expiryDate >= ? AND expiryDate <= DATE_ADD(?, INTERVAL 28 DAY)
      `, [tenantId, todayStr, todayStr]);

      response.stats = {
        totalItems: Number(totalItemsRes[0].total),
        lowStock: Number(lowStockRes[0].total),
        totalValue: Number(totalValueRes[0].total || 0),
        expiringSoon: Number(expiringSoonRes[0].total)
      };
    }

    return res.json(response);
  } catch (err) {
    console.error('[INVENTORY] List error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch inventory' });
  }
};

export const createProduct = async (req, res) => {
  const { tenantId } = req.user;
  const data = req.body;
  const id = ulid();
  const sku = data.sku || `HLI-${ulid().slice(-6).toUpperCase()}`;

  try {
    // 1. Check Plan Limits
    const [subs] = await db.query(`SELECT planName, status FROM subscription WHERE tenantId = ? LIMIT 1`, [tenantId]);
    const sub = subs[0];
    
    // During trial (status 2), provide MAX-tier access regardless of intended plan
    const plan = (sub?.status === 2) ? 'TRIAL' : (sub?.status === 0 ? sub.planName : 'LITE');

    const [productCountRes] = await db.query(`SELECT COUNT(*) as total FROM product WHERE tenantId = ?`, [tenantId]);
    const currentCount = Number(productCountRes[0]?.total || 0);

    const limits = { 'LITE': 15, 'PLUS': 60, 'MAX': 999999, 'TRIAL': 999999 };
    const limit = limits[plan] || 15;

    if (currentCount >= limit) {
      const msg = sub?.status === 1 
        ? `Your subscription has expired. Please renew to manage more than ${limit} items.` 
        : `Your ${plan} plan is limited to ${limit} items. Please upgrade to manage more product records.`;
      return res.status(403).json({ success: false, message: msg });
    }

    const isService = data.type === 'SERVICE';
    const hasExplicitStock = data.stock !== undefined && data.stock !== null && String(data.stock).trim() !== '';
    const shouldTrackStock = !isService && (data.trackStock !== undefined ? Boolean(data.trackStock) : hasExplicitStock);
    const initialStock = shouldTrackStock ? (parseInt(data.stock) || 0) : 0;

    await db.query(
      `INSERT INTO product (id, tenantId, name, category, price, buyingPrice, stockLevel, trackStock, sku, imageUrl, description, minLevel, isPerishable, type, expiryDate, isActive, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW())`,
      [
        id, tenantId, data.name, data.category || 'General', Number(data.price), 
        isService ? 0 : (Number(data.buyingPrice) || 0), 
        initialStock, shouldTrackStock ? 1 : 0, sku, data.imageUrl || null, data.description || null, 
        parseInt(data.minLevel) || 5, data.isPerishable ? 1 : 0, 
        data.type || 'GOOD', data.expiryDate || null
      ]
    );

    return res.json({ success: true, data: { id, sku } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const updateProduct = async (req, res) => {
  const { tenantId } = req.user;
  const { id } = req.params;
  const data = req.body;

  try {
    const [existing] = await db.query(`SELECT imageUrl FROM product WHERE id = ? AND tenantId = ?`, [id, tenantId]);
    const oldImageUrl = existing[0]?.imageUrl;

    let updateQuery = 'UPDATE product SET updatedAt = NOW()';
    const updateParams = [];

    if (data.name) { updateQuery += ', name = ?'; updateParams.push(data.name); }
    if (data.price !== undefined) { updateQuery += ', price = ?'; updateParams.push(Number(data.price)); }
    if (data.trackStock !== undefined) { 
      updateQuery += ', trackStock = ?'; 
      updateParams.push(data.trackStock ? 1 : 0); 
    }
    if (data.stock !== undefined) { 
      const stockStr = String(data.stock).trim();
      const parsedStock = stockStr === '' ? 0 : parseInt(stockStr);
      updateQuery += ', stockLevel = ?'; 
      updateParams.push(isNaN(parsedStock) ? 0 : parsedStock); 
      if (data.trackStock === undefined && stockStr !== '') {
        updateQuery += ', trackStock = 1';
      }
    }
    if (data.minLevel !== undefined) { updateQuery += ', minLevel = ?'; updateParams.push(parseInt(data.minLevel) || 0); }
    if (data.category) { updateQuery += ', category = ?'; updateParams.push(data.category); }
    if (data.buyingPrice !== undefined) { updateQuery += ', buyingPrice = ?'; updateParams.push(data.type === 'SERVICE' ? 0 : Number(data.buyingPrice)); }
    if (data.type) { updateQuery += ', type = ?'; updateParams.push(data.type); }
    if (data.isPerishable !== undefined) { updateQuery += ', isPerishable = ?'; updateParams.push(data.isPerishable ? 1 : 0); }
    if (data.expiryDate !== undefined) { updateQuery += ', expiryDate = ?'; updateParams.push(data.expiryDate || null); }
    if (data.description !== undefined) { updateQuery += ', description = ?'; updateParams.push(data.description || null); }
    if (data.imageUrl !== undefined) {
      updateQuery += ', imageUrl = ?';
      updateParams.push(data.imageUrl || null);
      if (oldImageUrl && oldImageUrl !== data.imageUrl) {
        await deleteFile(oldImageUrl);
      }
    }

    updateQuery += ' WHERE id = ? AND tenantId = ?';
    updateParams.push(id, tenantId);

    await db.query(updateQuery, updateParams);
    return res.json({ success: true, data: { id } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const deleteProduct = async (req, res) => {
  const { tenantId } = req.user;
  const { id } = req.params;
  try {
    const [existing] = await db.query(`SELECT imageUrl FROM product WHERE id = ? AND tenantId = ?`, [id, tenantId]);
    const oldImageUrl = existing[0]?.imageUrl;

    await db.query(`DELETE FROM product WHERE id = ? AND tenantId = ?`, [id, tenantId]);

    if (oldImageUrl) {
      await deleteFile(oldImageUrl);
    }
    return res.json({ success: true, data: { message: 'Product deleted' } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Delete failed' });
  }
};

export const uploadProductImage = async (req, res) => {
  const { tenantId } = req.user;
  const { id } = req.params;

  if (!req.files || !req.files.file) {
    return res.status(400).json({ success: false, message: 'No file uploaded' });
  }

  try {
    const [existing] = await db.query(`SELECT imageUrl FROM product WHERE id = ? AND tenantId = ?`, [id, tenantId]);
    const oldImageUrl = existing[0]?.imageUrl;

    const file = req.files.file;
    const imageUrl = await uploadFile(file, 'products', { tenantId });

    // Update database
    await db.query(`UPDATE product SET imageUrl = ? WHERE id = ? AND tenantId = ?`, [imageUrl, id, tenantId]);

    // Delete old file from storage if exists
    if (oldImageUrl && oldImageUrl !== imageUrl) {
      await deleteFile(oldImageUrl);
    }

    return res.json({ success: true, data: { imageUrl } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

