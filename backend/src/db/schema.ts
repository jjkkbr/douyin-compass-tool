import bcrypt from 'bcryptjs';
import { type DatabaseQuery, dbQuery, getDbStatus } from './database.js';

export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS shop_origin_memory (
  id SERIAL PRIMARY KEY,
  shop_name VARCHAR(255) UNIQUE NOT NULL,
  origin_city VARCHAR(128) NOT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'manual',
  updated_by VARCHAR(64) NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_settings (
  id SERIAL PRIMARY KEY,
  setting_key VARCHAR(64) UNIQUE NOT NULL,
  setting_value TEXT NOT NULL,
  updated_by VARCHAR(64) NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS team_users (
  id SERIAL PRIMARY KEY,
  username VARCHAR(64) UNIQUE NOT NULL,
  display_name VARCHAR(64) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'buyer',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  token_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  product_id VARCHAR(64) UNIQUE NOT NULL,
  register_date DATE NOT NULL DEFAULT CURRENT_DATE,
  brand_keyword VARCHAR(128) NOT NULL DEFAULT '',
  category_path VARCHAR(255) NOT NULL DEFAULT '',
  rank_type VARCHAR(64) NOT NULL DEFAULT '总榜',
  title TEXT NOT NULL,
  image_url TEXT NOT NULL DEFAULT '',
  image_local_path VARCHAR(255) NOT NULL DEFAULT '',
  image_phash VARCHAR(64) NOT NULL DEFAULT '',
  image_color_sig TEXT NOT NULL DEFAULT '',
  product_url TEXT NOT NULL,
  shop_name VARCHAR(255) NOT NULL DEFAULT '',
  price_text VARCHAR(64) NOT NULL DEFAULT '',
  sales_7d_exact INTEGER NULL,
  sales_range_text VARCHAR(64) NOT NULL DEFAULT '',
  gmv_range_text VARCHAR(64) NOT NULL DEFAULT '',
  origin_city VARCHAR(128) NOT NULL DEFAULT '',
  warehouse VARCHAR(128) NOT NULL DEFAULT '',
  cost_price NUMERIC(10, 2) NULL,
  style_code VARCHAR(128) NOT NULL DEFAULT '',
  buyer_name VARCHAR(64) NOT NULL DEFAULT '',
  status VARCHAR(64) NOT NULL DEFAULT '待挑选',
  remark TEXT NOT NULL DEFAULT '',
  created_by VARCHAR(64) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rank_snapshots (
  id SERIAL PRIMARY KEY,
  product_id VARCHAR(64) NOT NULL,
  snapshot_date DATE NOT NULL DEFAULT CURRENT_DATE,
  rank_type VARCHAR(64) NOT NULL DEFAULT '总榜',
  time_range VARCHAR(32) NOT NULL DEFAULT '近7天',
  rank_position INTEGER NOT NULL DEFAULT 0,
  sales_range_text VARCHAR(64) NOT NULL DEFAULT '',
  gmv_range_text VARCHAR(64) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(product_id, snapshot_date, rank_type)
);

CREATE TABLE IF NOT EXISTS similar_review_queue (
  id SERIAL PRIMARY KEY,
  candidate_product_id VARCHAR(64) UNIQUE NOT NULL,
  matched_product_id VARCHAR(64) NOT NULL,
  similarity_score NUMERIC(5, 2) NOT NULL,
  candidate_payload JSONB NOT NULL,
  review_status VARCHAR(32) NOT NULL DEFAULT 'pending',
  reviewed_by VARCHAR(64) NOT NULL DEFAULT '',
  reviewed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS warehouse_rules (
  id SERIAL PRIMARY KEY,
  origin_keyword VARCHAR(64) UNIQUE NOT NULL,
  warehouse_name VARCHAR(64) NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS monitor_tasks (
  id SERIAL PRIMARY KEY,
  task_name VARCHAR(128) NOT NULL,
  brand_keyword VARCHAR(128) NOT NULL,
  category_path VARCHAR(255) NOT NULL DEFAULT '服饰内衣 / 服装 / 男装',
  rank_type VARCHAR(64) NOT NULL DEFAULT '总榜',
  time_range VARCHAR(32) NOT NULL DEFAULT '近7天',
  top_n INTEGER NOT NULL DEFAULT 20,
  cron_expr VARCHAR(64) NOT NULL DEFAULT '0 9 * * *',
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ NULL,
  created_by VARCHAR(64) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_logs (
  id SERIAL PRIMARY KEY,
  task_id INTEGER NOT NULL,
  task_name VARCHAR(128) NOT NULL,
  run_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status VARCHAR(32) NOT NULL,
  fetched_count INTEGER NOT NULL DEFAULT 0,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error_msg TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS system_alerts (
  id SERIAL PRIMARY KEY,
  alert_type VARCHAR(64) NOT NULL,
  severity VARCHAR(16) NOT NULL DEFAULT 'warning',
  title VARCHAR(255) NOT NULL,
  detail TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

const DEFAULT_WAREHOUSE_RULES: Array<[string, string, number]> = [
  ['泉州', '泉州仓', 10],
  ['石狮', '泉州仓', 11],
  ['晋江', '泉州仓', 12],
  ['厦门', '泉州仓', 15],
  ['莆田', '泉州仓', 16],
  ['福州', '泉州仓', 18],
  ['广州', '广州仓', 20],
  ['东莞', '广州仓', 21],
  ['佛山', '广州仓', 22],
  ['中山', '广州仓', 23],
  ['普宁', '广州仓', 24],
  ['深圳', '广州仓', 25],
  ['杭州', '杭州仓', 30],
  ['嘉兴', '杭州仓', 31],
  ['湖州', '杭州仓', 32],
  ['宁波', '杭州仓', 33],
  ['温州', '杭州仓', 34],
  ['义乌', '杭州仓', 35],
  ['常熟', '常熟仓', 40],
  ['苏州', '常熟仓', 41],
  ['无锡', '常熟仓', 42],
  ['南通', '常熟仓', 43],
  ['武汉', '武汉仓', 50],
  ['天门', '武汉仓', 51],
  ['成都', '成都仓', 60],
  ['青岛', '青岛仓', 70],
];

export async function ensureSchemaAndSeed(
  query: DatabaseQuery = dbQuery,
  fallbackReason?: string,
  beforeSeed?: () => Promise<void>,
): Promise<void> {
  const statements = SCHEMA_DDL.split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const stmt of statements) {
    await query(stmt);
  }
  await query('ALTER TABLE team_users ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE');
  await query('ALTER TABLE team_users ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 1');
  await query('UPDATE team_users SET is_active = TRUE WHERE is_active IS NULL');
  await query('UPDATE team_users SET token_version = 1 WHERE token_version IS NULL');
  await query('ALTER TABLE team_users ALTER COLUMN is_active SET DEFAULT TRUE');
  await query('ALTER TABLE team_users ALTER COLUMN is_active SET NOT NULL');
  await query('ALTER TABLE team_users ALTER COLUMN token_version SET DEFAULT 1');
  await query('ALTER TABLE team_users ALTER COLUMN token_version SET NOT NULL');
  await beforeSeed?.();

  // Seed default team accounts if empty
  const userCount = await query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM team_users');
  if (Number(userCount.rows[0]?.cnt || 0) === 0) {
    const adminHash = await bcrypt.hash('admin123', 10);
    const buyerHash = await bcrypt.hash('buyer123', 10);
    await query(
      `INSERT INTO team_users (username, display_name, password_hash, role)
       VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ($9, $10, $11, $12)`,
      [
        'admin',
        '系统管理员',
        adminHash,
        'admin',
        'buyer_lin',
        '买手-小林',
        buyerHash,
        'buyer',
        'buyer_chen',
        '买手-阿陈',
        buyerHash,
        'buyer',
      ]
    );
  }

  // Seed default warehouse mapping rules if empty
  const ruleCount = await query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM warehouse_rules');
  if (Number(ruleCount.rows[0]?.cnt || 0) === 0) {
    for (const [kw, wh, prio] of DEFAULT_WAREHOUSE_RULES) {
      await query(
        `INSERT INTO warehouse_rules (origin_keyword, warehouse_name, priority)
         VALUES ($1, $2, $3) ON CONFLICT (origin_keyword) DO NOTHING`,
        [kw, wh, prio]
      );
    }
  }

  // Create alert if running in local fallback mode because remote wpc server was unreachable
  const status = getDbStatus();
  if (fallbackReason || (query === dbQuery && status.activeMode === 'local_pglite_fallback')) {
    const existing = await query(
      `SELECT id FROM system_alerts WHERE alert_type = 'db_fallback' AND is_read = FALSE LIMIT 1`
    );
    const detailText =
      '远程连接暂不可用：' +
      (fallbackReason || status.fallbackReason || '原因未知') +
      '。请点击右侧「连接诊断与一键修复」查看原因并一键同步。';
    if (existing.rowCount === 0) {
      await query(
        `INSERT INTO system_alerts (alert_type, severity, title, detail)
         VALUES ($1, $2, $3, $4)`,
        [
          'db_fallback',
          'warning',
          '远程服务器 wpc 数据库暂未连通，当前使用本地缓存库运行',
          detailText,
        ]
      );
    } else {
      await query(`UPDATE system_alerts SET detail = $1 WHERE id = $2`, [
        detailText,
        existing.rows[0].id,
      ]);
    }
  }
}
