import { dbQuery, type DatabaseQuery } from '../db/database.js';

export interface WarehouseRule {
  id: number;
  origin_keyword: string;
  warehouse_name: string;
  priority: number;
}

export async function listWarehouseRules(query: DatabaseQuery = dbQuery): Promise<WarehouseRule[]> {
  const res = await query<WarehouseRule>(
    'SELECT id, origin_keyword, warehouse_name, priority FROM warehouse_rules ORDER BY priority ASC, id ASC'
  );
  return res.rows;
}

export async function mapOriginToWarehouse(originCity: string, query: DatabaseQuery = dbQuery): Promise<string> {
  const cleaned = (originCity || '').trim();
  if (!cleaned) return '';

  const rules = await listWarehouseRules(query);
  for (const rule of rules) {
    if (cleaned.includes(rule.origin_keyword)) {
      return rule.warehouse_name;
    }
  }
  return '';
}

export async function upsertWarehouseRule(
  originKeyword: string,
  warehouseName: string,
  priority = 100
): Promise<WarehouseRule> {
  const res = await dbQuery<WarehouseRule>(
    `INSERT INTO warehouse_rules (origin_keyword, warehouse_name, priority)
     VALUES ($1, $2, $3)
     ON CONFLICT (origin_keyword)
     DO UPDATE SET warehouse_name = EXCLUDED.warehouse_name, priority = EXCLUDED.priority
     RETURNING id, origin_keyword, warehouse_name, priority`,
    [originKeyword.trim(), warehouseName.trim(), priority]
  );
  return res.rows[0];
}

export async function deleteWarehouseRule(id: number): Promise<void> {
  await dbQuery('DELETE FROM warehouse_rules WHERE id = $1', [id]);
}

export async function reapplyWarehouseRulesToEmptyProducts(): Promise<number> {
  const rules = await listWarehouseRules();
  const products = await dbQuery<{ id: number; origin_city: string; warehouse: string }>(
    `SELECT id, origin_city, warehouse FROM products WHERE origin_city <> ''`
  );
  let updated = 0;
  for (const row of products.rows) {
    const matched = rules.find((r) => row.origin_city.includes(r.origin_keyword));
    if (matched && matched.warehouse_name !== row.warehouse) {
      await dbQuery('UPDATE products SET warehouse = $1, updated_at = NOW() WHERE id = $2', [
        matched.warehouse_name,
        row.id,
      ]);
      updated++;
    }
  }
  return updated;
}
