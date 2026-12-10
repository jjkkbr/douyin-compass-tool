import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';

const tmpRoot = await fs.realpath(os.tmpdir());
const dataDir = await fs.mkdtemp(path.join(tmpRoot, 'compass-p1-'));
Object.assign(process.env, {
  APP_DATA_DIR: dataDir,
  APP_ENV_FILE: path.join(dataDir, 'unused.env'),
  APP_DESKTOP_MODE: '0',
  DB_CONNECTION_MODE: 'local_pg',
  HOST: '127.0.0.1',
  PORT: '0',
  JWT_SECRET: randomUUID() + randomUUID(),
  SSH_HOST: '',
  SSH_PRIVATE_KEY_PATH: '',
  SSH_KNOWN_HOSTS_PATH: '',
  BACKUP_ENABLED: 'false',
  BACKUP_UPLOAD_WPC: 'false',
  SIMILARITY_THRESHOLD: '85',
});

let app: Awaited<ReturnType<typeof import('../server.js')['startServer']>> | undefined;

try {
  const { startServer } = await import('../server.js');
  const { dbQuery } = await import('../db/database.js');
  const { hashPassword } = await import('../services/authSecurityService.js');
  app = await startServer();
  const origin = `http://127.0.0.1:${app.port}`;

  async function request(method: string, endpoint: string, token?: string, body?: unknown, status = 200, prefix = '/luopan/api') {
    const res = await fetch(`${origin}${prefix}${endpoint}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status !== status) assert.equal(res.status, status, `${method} ${endpoint}: ${await res.text()}`);
    return res;
  }

  async function login(username: string): Promise<string> {
    const password = randomUUID();
    await dbQuery('UPDATE team_users SET password_hash = $1 WHERE username = $2', [await hashPassword(password), username]);
    return (await (await request('POST', '/auth/login', undefined, { username, password })).json()).token;
  }

  const admin = await login('admin');
  const buyer = await login('buyer_lin');
  const shop = 'P1-记忆店铺';
  const productUrl = 'https://example.invalid/product';
  const insertProduct = async (productId: string, shopName: string, daysAgo = 0, complete = true, warehouse = '') => (
    await dbQuery<{ id: number }>(
      `INSERT INTO products (product_id, title, product_url, shop_name, register_date, sales_7d_exact, cost_price, style_code, warehouse)
       VALUES ($1::varchar, $1::varchar, $2, $3, CURRENT_DATE - $4::int, 12, $5, $6, $7) RETURNING id`,
      [productId, productUrl, shopName, daysAgo, complete ? 25 : null, complete ? 'SKU' : '  ', warehouse],
    )
  ).rows[0].id;

  const a = await insertProduct('p1-a', ` ${shop} `);
  const c = await insertProduct('p1-c', shop, 3, false, '原有仓库');
  const gap = await insertProduct('p1-gap', 'P1-断档店铺', 5);
  const updated = await (await request('PATCH', `/products/${a}`, buyer, { origin_city: ' 福建泉州 ' })).json();
  assert.equal(updated.item.origin_city, '福建泉州');
  assert.equal(updated.item.warehouse, '泉州仓');

  const registration = await (await request('POST', '/products/register-batch', buyer, {
    items: [{ productId: 'p1-b', title: 'P1 fixture B', shopName: shop, productUrl, imageUrl: '' }],
    sourceMode: 'demo', forceInsertAll: true,
  })).json();
  assert.equal(registration.summary.insertedCount, 1);
  const inherited = (await dbQuery("SELECT origin_city, warehouse FROM products WHERE product_id = 'p1-b'")).rows[0];
  assert.deepEqual(inherited, { origin_city: '福建泉州', warehouse: '泉州仓' });

  const retry = await (await request('POST', '/products/retry-missing-origins', buyer, { ids: [a, c], liveRetry: false })).json();
  assert.deepEqual(retry.result, { totalChecked: 1, filledFromMemory: 1, filledFromLive: 0, stillMissing: 0, updatedIds: [c] });
  assert.deepEqual((await dbQuery('SELECT origin_city, warehouse, sales_7d_exact FROM products WHERE id = $1', [c])).rows[0], {
    origin_city: '福建泉州', warehouse: '原有仓库', sales_7d_exact: 12,
  });
  await request('POST', '/products/retry-missing-origins', buyer, { liveRetry: 'false' }, 400);
  await request('POST', '/products/retry-missing-origins', buyer, { ids: [0] }, 400);

  await dbQuery(`INSERT INTO rank_snapshots (product_id, snapshot_date, rank_type) VALUES
    ('p1-a', CURRENT_DATE, 'rank-a'), ('p1-a', CURRENT_DATE - 1, 'rank-b'), ('p1-a', CURRENT_DATE - 2, 'rank-a'),
    ('p1-gap', CURRENT_DATE, 'rank-a'), ('p1-gap', CURRENT_DATE - 1, 'rank-a'),
    ('p1-gap', CURRENT_DATE - 1, 'rank-b'), ('p1-gap', CURRENT_DATE - 3, 'rank-a')`);
  for (const [filter, expected] of [
    ['today_new', ['p1-a', 'p1-b']], ['streak_3d', ['p1-a']], ['incomplete', ['p1-b', 'p1-c']],
  ] as const) {
    const result = await (await request('GET', `/products?quickFilter=${filter}`, buyer)).json();
    assert.deepEqual(result.items.map((item: { product_id: string }) => item.product_id).sort(), expected);
    assert.equal(result.total, expected.length);
    assert.deepEqual(result.quickCounts, { todayNew: 2, streak3d: 1, incomplete: 2, missingOrigin: 1 });
  }

  const batchUpdate = await (await request('POST', '/products/batch-update', buyer, {
    ids: [a, c, c], buyerName: ' P1 买手 ', status: '已挑选安排',
  })).json();
  assert.equal(batchUpdate.updatedCount, 2);
  const selected = await (await request('GET', `/products?ids[]=${a}&ids[]=${c}`, buyer)).json();
  assert.equal(selected.items.length, 2);
  for (const item of selected.items) {
    assert.equal(item.buyer_name, 'P1 买手');
    assert.equal(item.status, '已挑选安排');
  }
  await request('POST', '/products/batch-update', buyer, { ids: [1.5], status: '待挑选' }, 400);
  await request('POST', '/products/batch-update', buyer, { ids: [a], status: '  ' }, 400);
  await request('POST', '/products/batch-update', undefined, { ids: [a], status: '待挑选' }, 401);
  for (const [query, expectedRows] of [[`ids=${a},${c}`, 2], ['quickFilter=streak_3d', 1]] as const) {
    const xlsx = await request('GET', `/products/export/excel?${query}`, buyer);
    const buffer = await xlsx.arrayBuffer();
    assert.deepEqual([...new Uint8Array(buffer).slice(0, 2)], [0x50, 0x4b]);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const sheet = workbook.worksheets[0];
    assert.equal(sheet.rowCount, expectedRows + 1);
    for (let row = 2; row <= sheet.rowCount; row++) assert.equal(sheet.getCell(row, 11).text, 'P1 买手');
  }
  for (const ids of [`${a},bad`, `${a},`, '0', '2147483648']) {
    await request('GET', `/products/export/excel?ids=${ids}`, buyer, undefined, 400);
  }

  assert.equal((await (await request('GET', '/system/settings', buyer)).json()).similarityThreshold, 85);
  await request('PATCH', '/system/settings', buyer, { similarityThreshold: 90 }, 403);
  await request('PATCH', '/system/settings', admin, { similarityThreshold: 60 }, 400);
  await request('PATCH', '/system/settings', admin, { similarityThreshold: 99 }, 400);
  await request('PATCH', '/system/settings', admin, { similarityThreshold: null }, 400);
  const settings = await (await request('PATCH', '/system/settings', admin, { similarityThreshold: 90 })).json();
  assert.deepEqual(settings, { similarityThreshold: 90, minSimilarityThreshold: 75, maxSimilarityThreshold: 95 });
  assert.deepEqual(await (await request('GET', '/system/settings', buyer, undefined, 200, '/api')).json(), settings);

  const reviewIds: number[] = [];
  for (const productId of ['p1-ignored', 'p1-approved-a', 'p1-approved-b']) {
    const result = await dbQuery<{ id: number }>(
      `INSERT INTO similar_review_queue (candidate_product_id, matched_product_id, similarity_score, candidate_payload)
       VALUES ($1, 'p1-a', 95, $2::jsonb) RETURNING id`,
      [productId, JSON.stringify({ productId, shopName: shop, title: productId, productUrl })],
    );
    reviewIds.push(result.rows[0].id);
  }
  const [ignore, ...approve] = reviewIds;
  const ignored = await (await request('POST', '/reviews/batch-resolve', buyer, { ids: [ignore, ignore], action: 'ignore' })).json();
  assert.deepEqual(ignored.result, { processedCount: 1, skippedCount: 0, action: 'ignore' });
  const approved = await (await request('POST', '/reviews/batch-resolve', buyer, { ids: [ignore, ...approve, 999999], action: 'approve' })).json();
  assert.deepEqual(approved.result, { processedCount: 2, skippedCount: 2, action: 'approve' });
  const reviewedRows = (await dbQuery("SELECT product_id, origin_city, warehouse FROM products WHERE product_id LIKE 'p1-approved-%' ORDER BY product_id")).rows;
  assert.deepEqual(reviewedRows, ['p1-approved-a', 'p1-approved-b'].map((product_id) => ({ product_id, ...inherited })));
  assert.equal((await dbQuery("SELECT id FROM products WHERE product_id = 'p1-ignored'")).rowCount, 0);
  await request('POST', `/reviews/${ignore}/resolve`, buyer, { action: 'approve' }, 400);
  await request('POST', '/reviews/batch-resolve', buyer, { ids: [ignore], action: 'delete' }, 400);

  const task = { taskName: 'P1 task', brandKeyword: 'P1 brand', cronExpr: '0 9 * * *', isEnabled: false };
  await request('POST', '/tasks', buyer, { ...task, cronExpr: 'bad cron' }, 400);
  const created = await (await request('POST', '/tasks', buyer, task)).json();
  const endpoint = `/tasks/${created.item.id}`;
  const edited = await (await request('PATCH', endpoint, buyer, {
    taskName: ' Edited task ', brandKeyword: ' Edited brand ', topN: 250, cronExpr: ' 15  8 * * * ',
  })).json();
  assert.deepEqual([edited.item.task_name, edited.item.brand_keyword, edited.item.top_n, edited.item.cron_expr, edited.item.is_enabled],
    ['Edited task', 'Edited brand', 200, '15 8 * * *', false]);
  await request('PATCH', endpoint, buyer, { cronExpr: '60 9 * * *' }, 400);
  await request('PATCH', endpoint, buyer, { cronExpr: '0-1000000000 9 * * *' }, 400);
  await request('PATCH', endpoint, buyer, { taskName: '  ' }, 400);
  await request('PATCH', '/tasks/0', buyer, { topN: 3 }, 400);
  await request('PATCH', '/tasks/999999', buyer, { topN: 3 }, 404);
  const { items } = await (await request('GET', '/tasks', buyer)).json();
  assert.equal(items[0].cron_expr, '15 8 * * *');
  assert.equal((await dbQuery('SELECT id FROM products WHERE id = $1 AND origin_city = $2', [gap, ''])).rowCount, 1);

  console.log('P1 checks passed: shop origin memory, quick filters, batch collaboration and export, review settings and resolution, and task editing.');
} finally {
  try {
    await app?.close();
  } finally {
    const resolved = await fs.realpath(dataDir);
    if (path.dirname(resolved) === tmpRoot && path.basename(resolved).startsWith('compass-p1-')) {
      await fs.rm(resolved, { recursive: true, force: true });
    }
  }
}
