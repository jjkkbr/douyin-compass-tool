import { Router, type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { config } from '../config.js';
import { dbQuery, getDbStatus, safeDatabaseError } from '../db/database.js';
import { diagnoseWpcConnection, provisionAndSyncWpcDatabase, reconnectAndSyncWpcDatabase } from '../db/wpcProvisionService.js';
import {
  captureLoginPageScreenshot,
  checkCollectorStatus,
  clickOnControlledPage,
  focusControlledBrowserWindow,
  forceRefreshLoginQr,
  importCompassCookies,
  logoutCompassSession,
  openCompassLoginWindow,
  searchCompassRankProducts,
} from '../collector/compassCollector.js';
import {
  annotateItemsWithDedupStatus,
  registerProductsBatch,
  resolveSimilarReviewItem,
} from '../services/registrationService.js';
import {
  deleteWarehouseRule,
  listWarehouseRules,
  mapOriginToWarehouse,
  reapplyWarehouseRulesToEmptyProducts,
  upsertWarehouseRule,
} from '../services/warehouseService.js';
import {
  executeMonitorTaskById,
  reloadSchedulerJobs,
} from '../services/schedulerService.js';
import {
  listAlerts,
  markAlertRead,
  markAllAlertsRead,
} from '../services/alertService.js';
import { buildProductsExcelBuffer } from '../services/excelExportService.js';

export interface AuthUser {
  id: number;
  username: string;
  displayName: string;
  role: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ')
    ? header.slice(7)
    : typeof req.query.token === 'string'
      ? req.query.token
      : '';

  if (!token) {
    res.status(401).json({ error: '未登录或会话已过期，请先登录团队账号' });
    return;
  }

  try {
    const decoded = jwt.verify(token, config.jwtSecret) as AuthUser;
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: '登录凭证无效，请重新登录' });
  }
}

export const apiRouter = Router();

// ==================== 0. 抖音图床防盗链与大图缩略加速代理（自动重试 + 本地缓存） ====================
const ALLOWED_IMG_HOST_SUFFIXES = [
  '.ecombdimg.com',
  '.douyinpic.com',
  '.byteimg.com',
  '.jinritemai.com',
  '.pstatp.com',
];

const thumbCacheDir = path.join(config.paths.rootDataDir, 'thumb-cache');
fs.mkdir(thumbCacheDir, { recursive: true }).catch(() => {});

async function fetchImageWithRetry(targetUrl: string, retries = 3): Promise<Buffer> {
  let lastErr: any;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const resp = await fetch(targetUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Referer: 'https://compass.jinritemai.com/',
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const arr = await resp.arrayBuffer();
      if (arr.byteLength < 100) {
        throw new Error('Empty image payload');
      }
      return Buffer.from(arr);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
  }
  throw lastErr || new Error('Image fetch failed');
}

apiRouter.get('/proxy-image', async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '').trim();
    const mode = req.query.mode === 'full' ? 'full' : 'thumb';
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      res.status(400).end();
      return;
    }

    const parsed = new URL(rawUrl);
    const hostAllowed = ALLOWED_IMG_HOST_SUFFIXES.some((suffix) =>
      parsed.hostname.toLowerCase().endsWith(suffix)
    );
    if (!hostAllowed) {
      res.status(403).send('Forbidden image host');
      return;
    }

    const cacheKey = crypto
      .createHash('sha256')
      .update(`${mode}|${rawUrl}`)
      .digest('hex')
      .slice(0, 28);
    const cacheFile = path.join(thumbCacheDir, `${cacheKey}.jpg`);

    try {
      const cachedBuf = await fs.readFile(cacheFile);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(cachedBuf);
      return;
    } catch {
      // Cache miss: download and resize below
    }

    const originalBuf = await fetchImageWithRetry(rawUrl, 3);
    const dim = mode === 'full' ? 800 : 220;
    const processedBuf = await sharp(originalBuf)
      .resize(dim, dim, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: mode === 'full' ? 86 : 80 })
      .toBuffer();

    await fs.writeFile(cacheFile, processedBuf).catch(() => {});
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(processedBuf);
  } catch {
    res.status(502).end();
  }
});

// ==================== 1. 团队成员登录与账号管理 ====================
apiRouter.post('/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const userRes = await dbQuery<{
      id: number;
      username: string;
      display_name: string;
      password_hash: string;
      role: string;
    }>('SELECT * FROM team_users WHERE username = $1 LIMIT 1', [String(username || '').trim()]);

    if (userRes.rowCount === 0) {
      res.status(401).json({ error: '账号或密码错误' });
      return;
    }

    const u = userRes.rows[0];
    const valid = await bcrypt.compare(String(password || ''), u.password_hash);
    if (!valid) {
      res.status(401).json({ error: '账号或密码错误' });
      return;
    }

    const payload: AuthUser = {
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      role: u.role,
    };
    const token = jwt.sign(payload, config.jwtSecret, { expiresIn: '7d' });
    res.json({ token, user: payload });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

apiRouter.get('/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

apiRouter.get('/team/users', requireAuth, async (_req, res) => {
  const rows = await dbQuery(
    'SELECT id, username, display_name, role, created_at FROM team_users ORDER BY id ASC'
  );
  res.json({ items: rows.rows });
});

apiRouter.post('/team/users', requireAuth, async (req, res) => {
  try {
    const { username, displayName, password, role } = req.body || {};
    if (role === 'admin' && req.user?.role !== 'admin') {
      res.status(403).json({ error: '仅管理员可以创建管理员账号' });
      return;
    }
    if (!username || !displayName || !password) {
      res.status(400).json({ error: '请填写完整账号、姓名与初始密码' });
      return;
    }
    const hash = await bcrypt.hash(String(password), 10);
    const inserted = await dbQuery(
      `INSERT INTO team_users (username, display_name, password_hash, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, username, display_name, role, created_at`,
      [String(username).trim(), String(displayName).trim(), hash, role === 'admin' ? 'admin' : 'buyer']
    );
    res.json({ user: inserted.rows[0] });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// ==================== 2. 系统状态、数据库连接与站内提醒 ====================
apiRouter.get('/system/overview', requireAuth, async (_req, res) => {
  const [prodCnt, reviewCnt, taskCnt, alertCnt] = await Promise.all([
    dbQuery<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM products'),
    dbQuery<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM similar_review_queue WHERE review_status = 'pending'"
    ),
    dbQuery<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM monitor_tasks WHERE is_enabled = TRUE'
    ),
    dbQuery<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM system_alerts WHERE is_read = FALSE'
    ),
  ]);

  const collector = await checkCollectorStatus(true);
  const dbStatus = getDbStatus();

  res.json({
    counts: {
      totalProducts: Number(prodCnt.rows[0]?.cnt || 0),
      pendingReviews: Number(reviewCnt.rows[0]?.cnt || 0),
      enabledTasks: Number(taskCnt.rows[0]?.cnt || 0),
      unreadAlerts: Number(alertCnt.rows[0]?.cnt || 0),
    },
    collector,
    database: dbStatus,
  });
});

function requireDatabaseAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role !== 'admin' || !req.headers.authorization?.startsWith('Bearer ')) {
    res.status(403).json({ error: '需要管理员身份才能切换或初始化数据库' });
    return;
  }
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');
  if (!local && (!process.env.JWT_SECRET || config.jwtSecret.length < 32 || /^douyin-compass-team-secret/i.test(config.jwtSecret))) {
    res.status(403).json({ error: '仅允许本机执行数据库写操作；跨机器操作前请配置独立的 JWT_SECRET' });
    return;
  }
  next();
}

apiRouter.get('/system/db/diagnose', requireAuth, async (_req, res) => {
  if (config.desktop && !config.desktopRemote) {
    res.status(403).json({ error: '桌面版默认使用本地数据库，尚未配置远程数据库。' });
    return;
  }
  try {
    const diagnosis = await diagnoseWpcConnection();
    res.json({ database: getDbStatus(), diagnosis });
  } catch (error) {
    res.status(500).json({ error: safeDatabaseError(error) });
  }
});

apiRouter.post('/system/db/provision-and-sync', requireAuth, requireDatabaseAdmin, async (_req, res) => {
  if (config.desktop) {
    res.status(403).json({ error: '桌面版不执行远程服务器初始化，请联系数据库管理员。' });
    return;
  }
  try {
    res.json({ result: await provisionAndSyncWpcDatabase() });
  } catch (error) {
    res.status(500).json({ error: safeDatabaseError(error) });
  }
});

apiRouter.post('/system/db/reconnect', requireAuth, requireDatabaseAdmin, async (req, res) => {
  if (config.desktop && !config.desktopRemote) {
    res.status(403).json({ error: '桌面版默认使用本地数据库，尚未配置远程数据库。' });
    return;
  }
  if (req.body?.sync !== undefined && typeof req.body.sync !== 'boolean') {
    res.status(400).json({ error: 'sync 必须为布尔值' });
    return;
  }
  try {
    res.json(await reconnectAndSyncWpcDatabase(req.body?.sync !== false));
  } catch (error) {
    res.status(500).json({ error: '连接远程数据库失败：' + safeDatabaseError(error) });
  }
});

apiRouter.get('/alerts', requireAuth, async (req, res) => {
  const unreadOnly = req.query.unreadOnly === 'true';
  const items = await listAlerts(unreadOnly);
  res.json({ items });
});

apiRouter.post('/alerts/:id/read', requireAuth, async (req, res) => {
  await markAlertRead(Number(req.params.id));
  res.json({ ok: true });
});

apiRouter.post('/alerts/read-all', requireAuth, async (_req, res) => {
  await markAllAlertsRead();
  res.json({ ok: true });
});

// ==================== 3. 抖店登录与罗盘商品榜单实时搜索 ====================
apiRouter.get('/collector/status', requireAuth, async (req, res) => {
  const probe = req.query.probe !== 'false';
  const status = await checkCollectorStatus(probe);
  res.json({ status });
});

apiRouter.post('/collector/open-login', requireAuth, async (req, res) => {
  try {
    const bringToFront = req.body?.bringToFront !== false;
    const status = await openCompassLoginWindow(bringToFront);
    res.json({ status });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

apiRouter.post('/collector/focus-window', requireAuth, async (_req, res) => {
  try {
    const status = await focusControlledBrowserWindow();
    res.json({ status });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

apiRouter.get('/collector/login-screenshot', requireAuth, async (_req, res) => {
  try {
    const data = await captureLoginPageScreenshot();
    res.json(data);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

apiRouter.post('/collector/refresh-qr', requireAuth, async (_req, res) => {
  try {
    const data = await forceRefreshLoginQr();
    res.json(data);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

apiRouter.post('/collector/click-page', requireAuth, async (req, res) => {
  try {
    const xRatio = Number(req.body?.xRatio || 0.5);
    const yRatio = Number(req.body?.yRatio || 0.5);
    const data = await clickOnControlledPage(xRatio, yRatio);
    res.json(data);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

apiRouter.post('/collector/import-cookies', requireAuth, async (req, res) => {
  try {
    const status = await importCompassCookies(String(req.body?.cookies || ''));
    res.json({ status });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.post('/collector/logout', requireAuth, async (_req, res) => {
  try {
    await logoutCompassSession();
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

apiRouter.post('/compass/search', requireAuth, async (req, res) => {
  try {
    const {
      brandKeyword = '',
      categoryPath = '服饰内衣 / 服装 / 男装',
      rankType = '总榜',
      timeRange = '近7天',
      brandType = '不限',
      priceBand = '不限',
      maxItems = 20,
    } = req.body || {};

    const searchResult = await searchCompassRankProducts({
      brandKeyword,
      categoryPath,
      rankType,
      timeRange,
      brandType,
      priceBand,
      maxItems: Number(maxItems) || 20,
      mode: 'live',
    });

    const annotated = await annotateItemsWithDedupStatus(searchResult.items);
    res.json({
      sourceMode: searchResult.sourceMode,
      items: annotated,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// ==================== 4. 一键登记与疑似同款待审队列 ====================
apiRouter.post('/products/register-batch', requireAuth, async (req, res) => {
  try {
    const {
      items = [],
      brandKeyword = '',
      categoryPath = '',
      rankType = '总榜',
      timeRange = '近7天',
      sourceMode = 'live',
      forceInsertAll = false,
    } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: '请至少选择一件要登记的上榜商品' });
      return;
    }

    const summary = await registerProductsBatch({
      items,
      brandKeyword,
      categoryPath,
      rankType,
      timeRange,
      sourceMode,
      operatorName: req.user?.displayName || req.user?.username || '买手',
      forceInsertAll: Boolean(forceInsertAll),
    });

    res.json({ summary });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

apiRouter.get('/reviews', requireAuth, async (req, res) => {
  const status = String(req.query.status || 'pending');
  const sql = `
    SELECT
      q.id,
      q.candidate_product_id,
      q.matched_product_id,
      q.similarity_score::float AS similarity_score,
      q.candidate_payload,
      q.review_status,
      q.reviewed_by,
      q.reviewed_at,
      q.created_at,
      p.title AS matched_title,
      p.image_local_path AS matched_image_local_path,
      p.shop_name AS matched_shop_name,
      p.price_text AS matched_price_text,
      p.product_url AS matched_product_url,
      p.register_date AS matched_register_date,
      p.style_code AS matched_style_code,
      p.buyer_name AS matched_buyer_name
    FROM similar_review_queue q
    LEFT JOIN products p ON p.product_id = q.matched_product_id
    WHERE ($1 = 'all' OR q.review_status = $1)
    ORDER BY q.created_at DESC
  `;
  const rows = await dbQuery(sql, [status]);
  res.json({ items: rows.rows });
});

apiRouter.post('/reviews/:id/resolve', requireAuth, async (req, res) => {
  try {
    const action = req.body?.action === 'approve' ? 'approve' : 'ignore';
    await resolveSimilarReviewItem(
      Number(req.params.id),
      action,
      req.user?.displayName || '买手'
    );
    res.json({ ok: true });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.delete('/reviews/:id', requireAuth, async (req, res) => {
  await dbQuery('DELETE FROM similar_review_queue WHERE id = $1', [Number(req.params.id)]);
  res.json({ ok: true });
});

// ==================== 5. 选品数据库查询、在线编辑与带图导出 ====================
function buildProductFilterSql(query: Record<string, any>) {
  const clauses: string[] = [];
  const params: any[] = [];

  if (query.keyword) {
    params.push(`%${String(query.keyword).trim()}%`);
    clauses.push(
      `(title ILIKE $${params.length} OR shop_name ILIKE $${params.length} OR brand_keyword ILIKE $${params.length} OR style_code ILIKE $${params.length} OR product_id ILIKE $${params.length})`
    );
  }
  if (query.brandKeyword) {
    params.push(`%${String(query.brandKeyword).trim()}%`);
    clauses.push(`brand_keyword ILIKE $${params.length}`);
  }
  if (query.warehouse) {
    params.push(String(query.warehouse).trim());
    clauses.push(`warehouse = $${params.length}`);
  }
  if (query.status) {
    params.push(String(query.status).trim());
    clauses.push(`status = $${params.length}`);
  }
  if (query.buyerName) {
    params.push(`%${String(query.buyerName).trim()}%`);
    clauses.push(`buyer_name ILIKE $${params.length}`);
  }
  if (query.startDate) {
    params.push(String(query.startDate));
    clauses.push(`register_date >= $${params.length}::date`);
  }
  if (query.endDate) {
    params.push(String(query.endDate));
    clauses.push(`register_date <= $${params.length}::date`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return { whereSql, params };
}

apiRouter.get('/products', requireAuth, async (req, res) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.min(200, Math.max(10, Number(req.query.pageSize || 20)));
  const offset = (page - 1) * pageSize;

  const { whereSql, params } = buildProductFilterSql(req.query);
  const countRes = await dbQuery<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM products ${whereSql}`,
    params
  );

  const listParams = [...params, pageSize, offset];
  const rows = await dbQuery(
    `SELECT * FROM products ${whereSql} ORDER BY register_date DESC, id DESC LIMIT $${
      params.length + 1
    } OFFSET $${params.length + 2}`,
    listParams
  );

  res.json({
    total: Number(countRes.rows[0]?.cnt || 0),
    page,
    pageSize,
    items: rows.rows,
  });
});

apiRouter.patch('/products/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};

    // 若买手修改了同行发货地且未手工指定其他归属仓，自动根据规则推导归属仓
    if (body.origin_city !== undefined && body.warehouse === undefined) {
      const autoWh = await mapOriginToWarehouse(String(body.origin_city));
      if (autoWh) {
        body.warehouse = autoWh;
      }
    }

    const allowedFields = [
      'sales_7d_exact',
      'price_text',
      'origin_city',
      'warehouse',
      'cost_price',
      'style_code',
      'buyer_name',
      'status',
      'remark',
    ];

    const updates: string[] = [];
    const params: any[] = [];

    for (const key of allowedFields) {
      if (key in body) {
        let val = body[key];
        if (key === 'sales_7d_exact' || key === 'cost_price') {
          val = val === '' || val === null || val === undefined ? null : Number(val);
        }
        params.push(val);
        updates.push(`${key} = $${params.length}`);
      }
    }

    if (updates.length === 0) {
      res.status(400).json({ error: '没有可更新的字段' });
      return;
    }

    params.push(id);
    const updated = await dbQuery(
      `UPDATE products SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${
        params.length
      } RETURNING *`,
      params
    );

    res.json({ item: updated.rows[0] });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.delete('/products/:id', requireAuth, async (req, res) => {
  await dbQuery('DELETE FROM products WHERE id = $1', [Number(req.params.id)]);
  res.json({ ok: true });
});

apiRouter.get('/products/:productId/snapshots', requireAuth, async (req, res) => {
  const rows = await dbQuery(
    'SELECT * FROM rank_snapshots WHERE product_id = $1 ORDER BY snapshot_date DESC',
    [req.params.productId]
  );
  res.json({ items: rows.rows });
});

apiRouter.get('/products/export/excel', requireAuth, async (req, res) => {
  try {
    const { whereSql, params } = buildProductFilterSql(req.query);
    const rows = await dbQuery<any>(
      `SELECT * FROM products ${whereSql} ORDER BY register_date DESC, id DESC LIMIT 1000`,
      params
    );
    const buffer = await buildProductsExcelBuffer(rows.rows);
    const fileName = encodeURIComponent(
      `抖音罗盘选品登记_${new Date().toISOString().slice(0, 10)}.xlsx`
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${fileName}`);
    res.send(buffer);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== 6. 定时采集任务管理 ====================
apiRouter.get('/tasks', requireAuth, async (_req, res) => {
  const rows = await dbQuery('SELECT * FROM monitor_tasks ORDER BY id DESC');
  res.json({ items: rows.rows });
});

apiRouter.post('/tasks', requireAuth, async (req, res) => {
  try {
    const {
      taskName,
      brandKeyword,
      categoryPath = '服饰内衣 / 服装 / 男装',
      rankType = '总榜',
      timeRange = '近7天',
      topN = 20,
      cronExpr = '0 9 * * *',
      isEnabled = true,
    } = req.body || {};

    if (!taskName || !brandKeyword) {
      res.status(400).json({ error: '任务名称与搜索品牌不能为空' });
      return;
    }

    const inserted = await dbQuery(
      `INSERT INTO monitor_tasks (task_name, brand_keyword, category_path, rank_type, time_range, top_n, cron_expr, is_enabled, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        String(taskName).trim(),
        String(brandKeyword).trim(),
        String(categoryPath).trim(),
        String(rankType).trim(),
        String(timeRange).trim(),
        Math.min(200, Math.max(1, Number(topN) || 20)),
        String(cronExpr).trim(),
        Boolean(isEnabled),
        req.user?.displayName || '管理员',
      ]
    );
    await reloadSchedulerJobs();
    res.json({ item: inserted.rows[0] });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.patch('/tasks/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const {
      taskName,
      brandKeyword,
      categoryPath,
      rankType,
      timeRange,
      topN,
      cronExpr,
      isEnabled,
    } = req.body || {};

    const updated = await dbQuery(
      `UPDATE monitor_tasks SET
        task_name = COALESCE($1, task_name),
        brand_keyword = COALESCE($2, brand_keyword),
        category_path = COALESCE($3, category_path),
        rank_type = COALESCE($4, rank_type),
        time_range = COALESCE($5, time_range),
        top_n = COALESCE($6, top_n),
        cron_expr = COALESCE($7, cron_expr),
        is_enabled = COALESCE($8, is_enabled)
       WHERE id = $9 RETURNING *`,
      [
        taskName ?? null,
        brandKeyword ?? null,
        categoryPath ?? null,
        rankType ?? null,
        timeRange ?? null,
        topN !== undefined ? Number(topN) : null,
        cronExpr ?? null,
        isEnabled !== undefined ? Boolean(isEnabled) : null,
        id,
      ]
    );
    await reloadSchedulerJobs();
    res.json({ item: updated.rows[0] });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.delete('/tasks/:id', requireAuth, async (req, res) => {
  await dbQuery('DELETE FROM monitor_tasks WHERE id = $1', [Number(req.params.id)]);
  await reloadSchedulerJobs();
  res.json({ ok: true });
});

apiRouter.post('/tasks/:id/run', requireAuth, async (req, res) => {
  try {
    const result = await executeMonitorTaskById(Number(req.params.id), 'live');
    res.json({ result });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.get('/task-logs', requireAuth, async (req, res) => {
  const taskId = req.query.taskId ? Number(req.query.taskId) : null;
  const rows = taskId
    ? await dbQuery('SELECT * FROM task_logs WHERE task_id = $1 ORDER BY run_time DESC LIMIT 100', [
        taskId,
      ])
    : await dbQuery('SELECT * FROM task_logs ORDER BY run_time DESC LIMIT 100');
  res.json({ items: rows.rows });
});

// ==================== 7. 发货地 -> 归属仓规则管理 ====================
apiRouter.get('/warehouse-rules', requireAuth, async (_req, res) => {
  const items = await listWarehouseRules();
  res.json({ items });
});

apiRouter.post('/warehouse-rules', requireAuth, async (req, res) => {
  try {
    const { originKeyword, warehouseName, priority = 50 } = req.body || {};
    if (!originKeyword || !warehouseName) {
      res.status(400).json({ error: '发货地关键词与归属仓名称不能为空' });
      return;
    }
    const rule = await upsertWarehouseRule(originKeyword, warehouseName, Number(priority));
    res.json({ item: rule });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.delete('/warehouse-rules/:id', requireAuth, async (req, res) => {
  await deleteWarehouseRule(Number(req.params.id));
  res.json({ ok: true });
});

apiRouter.post('/warehouse-rules/reapply', requireAuth, async (_req, res) => {
  const updatedCount = await reapplyWarehouseRulesToEmptyProducts();
  res.json({ updatedCount });
});
