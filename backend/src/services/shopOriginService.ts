import { enrichProductDetailFromStorePage } from '../collector/compassCollector.js';
import { dbQuery, withDatabaseTransaction, type DatabaseQuery } from '../db/database.js';
import { mapOriginToWarehouse } from './warehouseService.js';

export const missingOriginSql = "COALESCE(TRIM(origin_city), '') = ''";

export async function rememberShopOrigin(
  shopName: string, originCity: string, source = 'manual', updatedBy = '', query: DatabaseQuery = dbQuery,
): Promise<void> {
  const shop = shopName.trim();
  const city = originCity.trim();
  if (!shop || !city) return;
  await query(
    `INSERT INTO shop_origin_memory (shop_name, origin_city, source, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (shop_name) DO UPDATE SET origin_city = EXCLUDED.origin_city, source = EXCLUDED.source,
       updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [shop, city, source, updatedBy],
  );
}

export async function lookupShopOrigin(shopName: string, query: DatabaseQuery = dbQuery): Promise<string> {
  const shop = shopName.trim();
  if (!shop) return '';
  const memory = await query<{ origin_city: string }>(
    'SELECT origin_city FROM shop_origin_memory WHERE shop_name = $1', [shop],
  );
  if (memory.rows[0]) return memory.rows[0].origin_city;

  const history = await query<{ origin_city: string }>(
    `SELECT TRIM(origin_city) AS origin_city FROM products
     WHERE TRIM(shop_name) = $1 AND TRIM(origin_city) <> '' ORDER BY updated_at DESC, id DESC LIMIT 1`, [shop],
  );
  const city = history.rows[0]?.origin_city;
  if (!city) return '';
  const remembered = await query<{ origin_city: string }>(
    `INSERT INTO shop_origin_memory (shop_name, origin_city, source) VALUES ($1, $2, 'history')
     ON CONFLICT (shop_name) DO NOTHING RETURNING origin_city`, [shop, city],
  );
  if (remembered.rowCount) return city;
  return (await query<{ origin_city: string }>(
    'SELECT origin_city FROM shop_origin_memory WHERE shop_name = $1', [shop],
  )).rows[0]?.origin_city ?? city;
}

interface MissingOriginRow {
  id: number;
  product_id: string;
  product_url: string;
  shop_name: string;
  title: string;
}

function isCompassProductUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && /(?:^|\.)(?:jinritemai|douyin)\.com$/i.test(url.hostname);
  } catch {
    return false;
  }
}

async function fillMissingOrigin(
  id: number, city: string, sales: number | null, query: DatabaseQuery = dbQuery,
): Promise<boolean> {
  const warehouse = await mapOriginToWarehouse(city, query);
  const result = await query(
    `UPDATE products SET origin_city = $1,
       warehouse = CASE WHEN COALESCE(TRIM(warehouse), '') = '' THEN $2 ELSE warehouse END,
       sales_7d_exact = COALESCE(sales_7d_exact, $3), updated_at = NOW()
     WHERE id = $4 AND ${missingOriginSql}`, [city, warehouse, sales, id],
  );
  return result.rowCount > 0;
}

export async function retryMissingOrigins(options: {
  ids?: number[]; liveRetry?: boolean; maxLiveAttempts?: number; operatorName?: string;
} = {}) {
  const ids = options.ids ? [...new Set(options.ids)].slice(0, 200) : undefined;
  const { rows } = await dbQuery<MissingOriginRow>(
    `SELECT id, product_id, product_url, shop_name, title FROM products
     WHERE ${missingOriginSql} ${ids ? 'AND id = ANY($1::int[])' : ''} ORDER BY id DESC LIMIT 200`,
    ids ? [ids] : [],
  );
  const updatedIds: number[] = [];
  const missing: MissingOriginRow[] = [];
  for (const row of rows) {
    const city = await lookupShopOrigin(row.shop_name || '');
    if (city && await fillMissingOrigin(row.id, city, null)) updatedIds.push(row.id);
    else if (!city) missing.push(row);
  }
  const filledFromMemory = updatedIds.length;

  if (options.liveRetry) {
    const limit = Math.min(20, Math.max(1, options.maxLiveAttempts || 10));
    for (const row of missing.filter(({ product_url }) => isCompassProductUrl(product_url)).slice(0, limit)) {
      const detail = await enrichProductDetailFromStorePage({
        productId: row.product_id, productUrl: row.product_url, title: row.title, shopName: row.shop_name,
        rankPosition: 0, imageUrl: '', priceText: '', gmvRangeText: '', clickRangeText: '',
        salesRangeText: '', conversionRateText: '',
      }, 'live');
      const city = detail.originCity.trim();
      if (!city) continue;
      const filled = await withDatabaseTransaction(async (query) => {
        if (!await fillMissingOrigin(row.id, city, detail.sales7dExact, query)) return false;
        await rememberShopOrigin(row.shop_name || '', city, 'live_retry', options.operatorName, query);
        return true;
      });
      if (filled) updatedIds.push(row.id);
    }
  }

  const remaining = rows.length ? await dbQuery<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM products WHERE id = ANY($1::int[]) AND ${missingOriginSql}`,
    [rows.map((row) => row.id)],
  ) : null;
  return {
    totalChecked: rows.length, filledFromMemory, filledFromLive: updatedIds.length - filledFromMemory,
    stillMissing: remaining?.rows[0].count ?? 0, updatedIds,
  };
}
