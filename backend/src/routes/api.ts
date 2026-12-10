import { Router, type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import cron from 'node-cron';
import sharp from 'sharp';
import { config } from '../config.js';
import { dbQuery, getDbStatus, safeDatabaseError, withDatabaseTransaction } from '../db/database.js';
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
  resolveSimilarReviewBatch,
  resolveSimilarReviewItem,
} from '../services/registrationService.js';
import { missingOriginSql, rememberShopOrigin, retryMissingOrigins } from '../services/shopOriginService.js';
import {
  getSimilarityThreshold,
  InvalidSimilarityThresholdError,
  MAX_SIMILARITY_THRESHOLD,
  MIN_SIMILARITY_THRESHOLD,
  setSimilarityThreshold,
} from '../services/settingsService.js';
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
import {
  clearLoginFailures, extractClientIp, getLoginLockout, hashPassword, recordLoginFailure,
  validatePasswordStrength, verifyPassword,
} from '../services/authSecurityService.js';
import {
  BackupInProgressError, InvalidBackupNameError, getBackupStatus, listLocalBackups,
  resolveSafeBackupFilePath, runBackupNow,
} from '../services/backupService.js';

export interface AuthUser {
  id: number;
  username: string;
  displayName: string;
  role: string;
}

interface AuthSessionUser extends AuthUser {
  tokenVersion: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthSessionUser;
    }
  }
}

async function requireAuth(req: Request, res: Response, next: NextFunction) {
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
    const decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as Partial<AuthSessionUser>;
    if (!Number.isInteger(Number(decoded.id))) {
      res.status(401).json({ error: '登录凭证无效，请重新登录' });
      return;
    }
    const current = await dbQuery<{ id: number; username: string; display_name: string; role: string; is_active: boolean; token_version: number }>(
      'SELECT id, username, display_name, role, is_active, token_version FROM team_users WHERE id = $1 LIMIT 1', [Number(decoded.id)]);
    const row = current.rows[0];
    if (!row || row.username !== decoded.username) {
      res.status(401).json({ error: '账号不存在，请重新登录' });
      return;
    }
    if (row.is_active !== true) {
      res.status(401).json({ error: '账号已停用，请联系管理员' });
      return;
    }
    if (Number(row.token_version) !== Number(decoded.tokenVersion ?? 1)) {
      res.status(401).json({ error: '登录状态已更新，请重新登录' });
      return;
    }
    req.user = { id: Number(row.id), username: row.username, displayName: row.display_name, role: row.role, tokenVersion: Number(row.token_version) };
    next();
  } catch {
    res.status(401).json({ error: '登录凭证无效，请重新登录' });
  }
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role !== 'admin' || !req.headers.authorization?.startsWith('Bearer ')) {
    res.status(403).json({ error: '仅管理员可以执行此操作' });
    return;
  }
  next();
}

export const apiRouter = Router();

function memberId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return id <= 2147483647 ? id : null;
}

function parseIdList(value: unknown, limit: number, fromQuery = false): number[] | null {
  const list = fromQuery && typeof value === 'string' ? (value === '' ? [] : value.split(',')) : value;
  if (!Array.isArray(list) || list.length > limit || (!fromQuery && list.length === 0)) return null;
  const ids: number[] = [];
  for (const entry of list) {
    const id = typeof entry === 'number' ? entry : fromQuery ? memberId(typeof entry === 'string' ? entry.trim() : entry) : null;
    if (id === null || !Number.isInteger(id) || id < 1 || id > 2147483647) return null;
    ids.push(id);
  }
  return ids;
}

apiRouter.patch('/team/users/:id/password', requireAuth, requireAdmin, async (req, res) => {
  const id = memberId(req.params.id);
  const password = req.body?.newPassword ?? req.body?.password;
  const error = validatePasswordStrength(password);
  if (!id || error) {
    res.status(400).json({ error: error || '成员编号无效' });
    return;
  }
  try {
    const updated = await dbQuery<{ username: string }>(
      `UPDATE team_users SET password_hash = $1, token_version = token_version + 1
       WHERE id = $2 RETURNING username`, [await hashPassword(password), id]);
    if (!updated.rowCount) {
      res.status(404).json({ error: '成员不存在' });
      return;
    }
    clearLoginFailures(updated.rows[0].username);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: '重置密码失败，请稍后重试' });
  }
});

async function changeMember(req: Request, res: Response, action: 'enable' | 'disable' | 'delete') {
  const id = memberId(req.params.id);
  const actor = req.user!;
  if (!id) {
    res.status(400).json({ error: '成员编号无效' });
    return;
  }
  if (id === actor.id && action !== 'enable') {
    res.status(400).json({ error: '不能停用或删除当前登录的管理员账号' });
    return;
  }
  try {
    const result = await withDatabaseTransaction(async (query) => {
      await query('LOCK TABLE team_users IN SHARE ROW EXCLUSIVE MODE');
      const authorized = await query(
        `SELECT id FROM team_users WHERE id = $1 AND token_version = $2 AND is_active AND role = 'admin'`,
        [actor.id, actor.tokenVersion]);
      if (!authorized.rowCount) return { status: 401, error: '管理员会话已失效，请重新登录' };
      const { rows: [target] } = await query<{ username: string; role: string; is_active: boolean }>(
        'SELECT username, role, is_active FROM team_users WHERE id = $1', [id]);
      if (!target) return { status: 404, error: '成员不存在' };
      if (action !== 'enable' && target.role === 'admin' && target.is_active) {
        const other = await query(`SELECT id FROM team_users WHERE role = 'admin' AND is_active AND id <> $1 LIMIT 1`, [id]);
        if (!other.rowCount) return { status: 400, error: '必须保留至少一个启用状态的管理员' };
      }
      if (action === 'delete') await query('DELETE FROM team_users WHERE id = $1', [id]);
      else await query(
        `UPDATE team_users SET is_active = $1::boolean,
         token_version = token_version + CASE WHEN is_active AND NOT $1::boolean THEN 1 ELSE 0 END
         WHERE id = $2`, [action === 'enable', id]);
      return { username: target.username };
    });
    if (result.status) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    if (action !== 'disable') clearLoginFailures(result.username);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: '更新成员失败，请稍后重试' });
  }
}

apiRouter.patch('/team/users/:id/status', requireAuth, requireAdmin, async (req, res) => {
  const isActive = req.body?.isActive ?? req.body?.is_active;
  if (typeof isActive !== 'boolean') {
    res.status(400).json({ error: '启用状态必须为布尔值' });
    return;
  }
  await changeMember(req, res, isActive ? 'enable' : 'disable');
});

apiRouter.delete('/team/users/:id', requireAuth, requireAdmin, async (req, res) => {
  await changeMember(req, res, 'delete');
});

apiRouter.use('/system/backup', requireAuth, requireAdmin, (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

apiRouter.get('/system/backup/status', async (_req, res) => {
  try {
    res.json({ ...getBackupStatus(), files: await listLocalBackups() });
  } catch {
    res.status(500).json({ error: '无法读取本地备份列表' });
  }
});

apiRouter.post('/system/backup/run', async (_req, res) => {
  try {
    res.json({ result: await runBackupNow() });
  } catch (error) {
    if (error instanceof BackupInProgressError) {
      res.status(409).json({ error: error.message });
      return;
    }
    res.status(500).json({ error: '生成本地备份失败，请检查数据目录、可用空间与 tar' });
  }
});

apiRouter.get('/system/backup/download', async (req, res) => {
  const { file } = req.query;
  if (file !== undefined && typeof file !== 'string') {
    res.status(400).json({ error: '备份文件名无效' });
    return;
  }
  try {
    const target = await resolveSafeBackupFilePath(file);
    if (!target) {
      res.status(404).json({ error: '未找到备份文件' });
      return;
    }
    res.download(target, path.basename(target), { cacheControl: false }, (error) => {
      if (error && !res.headersSent) {
        const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
        res.status(missing ? 404 : 500).json({ error: missing ? '未找到备份文件' : '下载备份失败' });
      } else if (error) res.destroy();
    });
  } catch (error) {
    if (error instanceof InvalidBackupNameError) {
      res.status(400).json({ error: error.message });
      return;
    }
    res.status(500).json({ error: '下载备份失败' });
  }
});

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
    const normalizedUsername = String(username || '').trim();
    const ip = extractClientIp(req);
    const lockout = getLoginLockout(ip, normalizedUsername);
    if (lockout.locked) {
      res.setHeader('Retry-After', lockout.remainingSeconds);
      res.status(429).json({ error: `登录尝试过多，请 ${lockout.remainingSeconds} 秒后重试`, remainingSeconds: lockout.remainingSeconds });
      return;
    }
    const userRes = await dbQuery<{
      id: number;
      username: string;
      display_name: string;
      password_hash: string;
      role: string;
      is_active: boolean;
      token_version: number;
    }>('SELECT id, username, display_name, password_hash, role, is_active, token_version FROM team_users WHERE username = $1 LIMIT 1', [normalizedUsername]);

    const u = userRes.rows[0];
    if (u && u.is_active !== true) {
      res.status(403).json({ error: '账号已停用，请联系管理员' });
      return;
    }
    const valid = await verifyPassword(password, u?.password_hash);
    if (!u || !valid) {
      recordLoginFailure(ip, normalizedUsername);
      res.status(401).json({ error: '账号或密码错误' });
      return;
    }
    clearLoginFailures(normalizedUsername, ip);

    const payload: AuthSessionUser = {
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      role: u.role,
      tokenVersion: Number(u.token_version),
    };
    res.json(signSession(payload));
  } catch {
    res.status(503).json({ error: '登录服务暂不可用，请稍后重试' });
  }
});

apiRouter.get('/auth/me', requireAuth, (req, res) => {
  const { tokenVersion: _tokenVersion, ...user } = req.user!;
  res.json({ user });
});

function signSession({ tokenVersion, ...user }: AuthSessionUser) {
  const token = jwt.sign({ ...user, tokenVersion }, config.jwtSecret, { expiresIn: '7d', algorithm: 'HS256' });
  return { token, user };
}

apiRouter.post('/auth/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const passwordError = validatePasswordStrength(newPassword);
  if (passwordError) {
    res.status(400).json({ error: passwordError });
    return;
  }
  const user = req.user!;
  try {
    const current = await dbQuery<{ password_hash: string }>(
      'SELECT password_hash FROM team_users WHERE id = $1 AND is_active AND token_version = $2',
      [user.id, user.tokenVersion]);
    const hash = current.rows[0]?.password_hash;
    if (!hash) {
      res.status(401).json({ error: '登录状态已更新，请重新登录' });
      return;
    }
    if (!await verifyPassword(currentPassword, hash)) {
      res.status(400).json({ error: '当前密码不正确' });
      return;
    }
    if (await verifyPassword(newPassword, hash)) {
      res.status(400).json({ error: '新密码不能与当前密码相同' });
      return;
    }
    const updated = await dbQuery<{ token_version: number }>(
      `UPDATE team_users SET password_hash = $1, token_version = token_version + 1
       WHERE id = $2 AND is_active AND token_version = $3 RETURNING token_version`,
      [await hashPassword(newPassword), user.id, user.tokenVersion]);
    if (!updated.rowCount) {
      res.status(401).json({ error: '登录状态已更新，请重新登录' });
      return;
    }
    clearLoginFailures(user.username);
    res.json(signSession({ ...user, tokenVersion: Number(updated.rows[0].token_version) }));
  } catch {
    res.status(500).json({ error: '修改密码失败，请稍后重试' });
  }
});

const memberColumns = 'id, username, display_name, role, is_active, created_at';

apiRouter.get('/team/users', requireAuth, async (_req, res) => {
  const rows = await dbQuery(
    `SELECT ${memberColumns} FROM team_users ORDER BY id ASC`
  );
  res.json({ items: rows.rows });
});

apiRouter.post('/team/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { username, displayName, password, role = 'buyer' } = req.body || {};
    if (role !== 'admin' && role !== 'buyer') {
      res.status(400).json({ error: '角色必须为 admin 或 buyer' });
      return;
    }
    if (typeof username !== 'string' || typeof displayName !== 'string'
        || !username.trim() || !displayName.trim() || username.length > 64 || displayName.length > 64
        || username.includes('\u0000') || displayName.includes('\u0000')) {
      res.status(400).json({ error: '请填写完整账号、姓名与初始密码' });
      return;
    }
    const passwordError = validatePasswordStrength(password);
    if (passwordError) {
      res.status(400).json({ error: passwordError });
      return;
    }
    const inserted = await dbQuery(
      `INSERT INTO team_users (username, display_name, password_hash, role)
       VALUES ($1, $2, $3, $4)
       RETURNING ${memberColumns}`,
      [username.trim(), displayName.trim(), await hashPassword(password), role]
    );
    res.json({ user: inserted.rows[0] });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      res.status(409).json({ error: '该登录账号已存在' });
      return;
    }
    res.status(500).json({ error: '创建成员失败，请稍后重试' });
  }
});

// ==================== 2. 系统状态、数据库连接与站内提醒 ====================
function similaritySettings(similarityThreshold: number) {
  return { similarityThreshold, minSimilarityThreshold: MIN_SIMILARITY_THRESHOLD, maxSimilarityThreshold: MAX_SIMILARITY_THRESHOLD };
}

apiRouter.get('/system/settings', requireAuth, async (_req, res) => {
  try {
    res.json(similaritySettings(await getSimilarityThreshold()));
  } catch {
    res.status(500).json({ error: '读取同款检测设置失败' });
  }
});

apiRouter.patch('/system/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const threshold = await setSimilarityThreshold(req.body?.similarityThreshold, req.user?.displayName || req.user?.username);
    res.json(similaritySettings(threshold));
  } catch (error) {
    if (error instanceof InvalidSimilarityThresholdError) res.status(400).json({ error: error.message });
    else res.status(500).json({ error: '保存同款检测设置失败' });
  }
});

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
  const probe = req.query.probe === 'true';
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

apiRouter.post('/collector/logout', requireAuth, requireAdmin, async (_req, res) => {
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

apiRouter.post('/reviews/batch-resolve', requireAuth, async (req, res) => {
  const ids = parseIdList(req.body?.ids, 200);
  const action = req.body?.action;
  if (!ids || (action !== 'ignore' && action !== 'approve')) {
    res.status(400).json({ error: '请选择 1 到 200 条待审记录及有效的审核操作' });
    return;
  }
  try {
    const result = await resolveSimilarReviewBatch(ids, action, req.user?.displayName || req.user?.username || '买手');
    res.json({ result });
  } catch {
    res.status(500).json({ error: '批量审核未完成，请刷新列表查看已处理项' });
  }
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
const productQuickFilters = {
  today_new: 'register_date = CURRENT_DATE',
  incomplete: "(sales_7d_exact IS NULL OR cost_price IS NULL OR COALESCE(TRIM(style_code), '') = '')",
  streak_3d: `product_id IN (
    SELECT product_id FROM (
      SELECT product_id, snapshot_date - (DENSE_RANK() OVER (PARTITION BY product_id ORDER BY snapshot_date))::int AS grp
      FROM (SELECT DISTINCT product_id, snapshot_date FROM rank_snapshots) dates
    ) grouped GROUP BY product_id, grp HAVING COUNT(*) >= 3
  )`,
} as const;

function buildProductFilterSql(query: Request['query']) {
  const clauses: string[] = [];
  const params: any[] = [];

  const ids = query.ids === undefined ? [] : parseIdList(query.ids, 1000, true);
  if (!ids) return null;
  if (ids.length) {
    params.push(ids);
    clauses.push(`id = ANY($${params.length}::int[])`);
  }
  const quickFilter = query.quickFilter;
  if (quickFilter === 'today_new' || quickFilter === 'incomplete' || quickFilter === 'streak_3d') {
    clauses.push(productQuickFilters[quickFilter]);
  }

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
  const filters = buildProductFilterSql(req.query);
  if (!filters) {
    res.status(400).json({ error: '商品编号必须是正整数，最多 1000 个' });
    return;
  }
  const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
  const pageSize = Math.min(200, Math.max(10, Math.floor(Number(req.query.pageSize) || 20)));
  const { whereSql, params } = filters;
  try {
    const [count, rows, quick] = await Promise.all([
      dbQuery<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM products ${whereSql}`, params),
      dbQuery(`SELECT * FROM products ${whereSql} ORDER BY register_date DESC, id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, pageSize, (page - 1) * pageSize]),
      dbQuery(`SELECT COUNT(*) FILTER (WHERE ${productQuickFilters.today_new})::int AS "todayNew",
        COUNT(*) FILTER (WHERE ${productQuickFilters.streak_3d})::int AS "streak3d",
        COUNT(*) FILTER (WHERE ${productQuickFilters.incomplete})::int AS incomplete,
        COUNT(*) FILTER (WHERE ${missingOriginSql})::int AS "missingOrigin" FROM products`),
    ]);
    res.json({ total: count.rows[0].cnt, page, pageSize, items: rows.rows, quickCounts: quick.rows[0] });
  } catch {
    res.status(500).json({ error: '读取选品库失败' });
  }
});

apiRouter.post('/products/batch-update', requireAuth, async (req, res) => {
  const { ids: rawIds, buyerName, status } = req.body || {};
  const ids = parseIdList(rawIds, 200);
  if (!ids || (buyerName === undefined && status === undefined)
    || (buyerName !== undefined && (typeof buyerName !== 'string' || buyerName.trim().length > 64))
    || (status !== undefined && (typeof status !== 'string' || !status.trim() || status.trim().length > 64))) {
    res.status(400).json({ error: '请选择 1 到 200 件商品并填写有效的买手姓名或状态（最多 64 字）' });
    return;
  }
  try {
    const result = await dbQuery(`UPDATE products SET buyer_name = COALESCE($1, buyer_name),
      status = COALESCE($2, status), updated_at = NOW() WHERE id = ANY($3::int[])`,
    [buyerName?.trim() ?? null, status?.trim() ?? null, ids]);
    res.json({ updatedCount: result.rowCount });
  } catch {
    res.status(500).json({ error: '批量更新商品失败' });
  }
});

apiRouter.post('/products/retry-missing-origins', requireAuth, async (req, res) => {
  const { ids: rawIds, liveRetry = false, maxLiveAttempts } = req.body || {};
  const ids = rawIds === undefined ? undefined : parseIdList(rawIds, 200);
  if (ids === null || typeof liveRetry !== 'boolean'
    || (maxLiveAttempts !== undefined && (!Number.isSafeInteger(maxLiveAttempts) || maxLiveAttempts < 1))) {
    res.status(400).json({ error: '发货地重试参数无效，最多可指定 200 件商品' });
    return;
  }
  try {
    const result = await retryMissingOrigins({ ids, liveRetry, maxLiveAttempts, operatorName: req.user?.displayName || req.user?.username });
    res.json({ result });
  } catch {
    res.status(500).json({ error: '发货地补全未完成，请刷新列表查看已更新项' });
  }
});

apiRouter.patch('/products/:id', requireAuth, async (req, res) => {
  try {
    const id = memberId(req.params.id);
    if (!id) {
      res.status(400).json({ error: '商品编号无效' });
      return;
    }
    const body = req.body || {};
    if (typeof body.origin_city === 'string') body.origin_city = body.origin_city.trim();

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
    const item = await withDatabaseTransaction(async (query) => {
      const updated = await query(`UPDATE products SET ${updates.join(', ')}, updated_at = NOW()
        WHERE id = $${params.length} RETURNING *`, params);
      const row = updated.rows[0];
      if (row?.shop_name && row.origin_city) {
        await rememberShopOrigin(row.shop_name, row.origin_city, 'manual', req.user?.displayName || req.user?.username, query);
      }
      return row;
    });
    if (!item) {
      res.status(404).json({ error: '商品不存在' });
      return;
    }
    res.json({ item });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.delete('/products/:id', requireAuth, requireAdmin, async (req, res) => {
  const id = memberId(req.params.id);
  if (!id) {
    res.status(400).json({ error: '商品编号无效' });
    return;
  }
  try {
    await dbQuery('DELETE FROM products WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: '删除商品失败，请稍后重试' });
  }
});

apiRouter.get('/products/:productId/snapshots', requireAuth, async (req, res) => {
  const rows = await dbQuery(
    'SELECT * FROM rank_snapshots WHERE product_id = $1 ORDER BY snapshot_date DESC',
    [req.params.productId]
  );
  res.json({ items: rows.rows });
});

apiRouter.get('/products/export/excel', requireAuth, async (req, res) => {
  const filters = buildProductFilterSql(req.query);
  if (!filters) {
    res.status(400).json({ error: '商品编号必须是正整数，最多 1000 个' });
    return;
  }
  try {
    const { whereSql, params } = filters;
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
function normalizeTaskCron(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const expression = value.trim().replace(/\s+/g, ' ');
  const fields = expression.split(' ').length;
  if (expression.length > 128 || (fields !== 5 && fields !== 6) || /[a-z]\d|\d[a-z]/i.test(expression)) return null;
  // node-cron expands numeric ranges before checking field bounds.
  for (const range of expression.matchAll(/([a-z]+|\d+)-([a-z]+|\d+)/gi)) {
    if (range.slice(1).some((bound) => bound.length > 9 || (/^\d+$/.test(bound) && Number(bound) > 59))) return null;
  }
  return cron.validate(expression) ? expression : null;
}

function normalizeTaskTopN(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(200, Math.max(1, Math.trunc(number))) : null;
}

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

    if (typeof taskName !== 'string' || !taskName.trim() || typeof brandKeyword !== 'string' || !brandKeyword.trim()) {
      res.status(400).json({ error: '任务名称与搜索品牌不能为空' });
      return;
    }
    const normalizedCron = normalizeTaskCron(cronExpr);
    const normalizedTopN = normalizeTaskTopN(topN);
    if (!normalizedCron || normalizedTopN === null) {
      res.status(400).json({ error: '请输入有效的 Cron 表达式和抓取商品数量' });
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
        normalizedTopN,
        normalizedCron,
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
    const id = memberId(req.params.id);
    if (!id) {
      res.status(400).json({ error: '任务编号无效' });
      return;
    }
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

    if ((taskName !== undefined && (typeof taskName !== 'string' || !taskName.trim()))
      || (brandKeyword !== undefined && (typeof brandKeyword !== 'string' || !brandKeyword.trim()))) {
      res.status(400).json({ error: '任务名称与搜索品牌不能为空' });
      return;
    }
    const normalizedCron = cronExpr === undefined ? null : normalizeTaskCron(cronExpr);
    const normalizedTopN = topN === undefined ? null : normalizeTaskTopN(topN);
    if ((cronExpr !== undefined && !normalizedCron) || (topN !== undefined && normalizedTopN === null)) {
      res.status(400).json({ error: '请输入有效的 Cron 表达式和抓取商品数量' });
      return;
    }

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
        taskName?.trim() ?? null,
        brandKeyword?.trim() ?? null,
        categoryPath ?? null,
        rankType ?? null,
        timeRange ?? null,
        normalizedTopN,
        normalizedCron,
        isEnabled !== undefined ? Boolean(isEnabled) : null,
        id,
      ]
    );
    if (!updated.rowCount) {
      res.status(404).json({ error: '定时任务不存在' });
      return;
    }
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
