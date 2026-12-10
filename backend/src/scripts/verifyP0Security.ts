import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const tmpRoot = await fs.realpath(os.tmpdir());
const dataDir = await fs.mkdtemp(path.join(tmpRoot, 'compass-p0-'));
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
  BACKUP_RETENTION_COUNT: '1',
});

let app: Awaited<ReturnType<typeof import('../server.js')['startServer']>> | undefined;

try {
  const { startServer } = await import('../server.js');
  const { dbQuery } = await import('../db/database.js');
  const { checkCollectorStatus, enqueueCollectorTask } = await import('../collector/compassCollector.js');
  const { extractClientIp, hashPassword, resetRateLimiterForTest } = await import('../services/authSecurityService.js');
  resetRateLimiterForTest();
  app = await startServer();
  const origin = `http://127.0.0.1:${app.port}`;

  function request(method: string, endpoint: string, token?: string, body?: unknown, prefix = '/luopan/api') {
    return fetch(`${origin}${prefix}${endpoint}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  }

  async function expectStatus(response: Promise<Response>, status: number) {
    const received = await response;
    assert.equal(received.status, status, `${received.url.split('?')[0]} returned unexpected status`);
    return received;
  }

  function login(username: string, password: string) {
    return request('POST', '/auth/login', undefined, { username, password });
  }

  const adminPassword = randomUUID();
  const buyerPassword = randomUUID();
  await dbQuery('UPDATE team_users SET password_hash = $1 WHERE username = $2', [await hashPassword(adminPassword), 'admin']);
  await dbQuery('UPDATE team_users SET password_hash = $1 WHERE username = $2', [await hashPassword(buyerPassword), 'buyer_lin']);

  await expectStatus(request('GET', '/products'), 401);
  await expectStatus(request('GET', '/system/backup/status'), 401);
  const forwarded = { 'x-forwarded-for': '203.0.113.7, 127.0.0.1', 'x-real-ip': '203.0.113.8' };
  assert.equal(extractClientIp({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: forwarded }), '203.0.113.7');
  assert.equal(extractClientIp({ socket: { remoteAddress: '192.0.2.9' }, headers: forwarded }), '192.0.2.9');
  const unknownPassword = randomUUID();
  for (let i = 0; i < 5; i++) await expectStatus(login('buyer_lin', unknownPassword), 401);
  const limited = await expectStatus(login('buyer_lin', buyerPassword), 429);
  const { remainingSeconds } = await limited.json();
  assert.ok(remainingSeconds > 0 && remainingSeconds <= 900);
  assert.equal(limited.headers.get('retry-after'), String(remainingSeconds));
  const admin = await (await expectStatus(login('admin', adminPassword), 200)).json();
  await expectStatus(request('GET', '/auth/me', admin.token, undefined, '/api'), 200);

  const firstReset = randomUUID();
  const { items: members } = await (await expectStatus(request('GET', '/team/users', admin.token), 200)).json();
  assert.ok(members.every((item: object) => !('password_hash' in item) && !('token_version' in item)));
  const id = members.find((item: { username: string }) => item.username === 'buyer_lin').id;
  await expectStatus(request('PATCH', `/team/users/${id}/password`, admin.token, { newPassword: firstReset }), 200);
  const buyer = await (await expectStatus(login('buyer_lin', firstReset), 200)).json();

  for (const [method, endpoint] of [
    ['DELETE', '/products/1'], ['POST', '/collector/logout'], ['POST', '/team/users'],
    ['GET', '/system/backup/status'], ['POST', '/system/backup/run'], ['GET', '/system/backup/download'],
    ['PATCH', `/team/users/${id}/password`], ['PATCH', `/team/users/${id}/status`], ['DELETE', `/team/users/${id}`],
  ]) await expectStatus(request(method, endpoint, buyer.token), 403);

  const longPassword = randomUUID().repeat(3);
  const updated = await (await expectStatus(request('POST', '/auth/change-password', buyer.token, {
    currentPassword: firstReset, newPassword: longPassword,
  }), 200)).json();
  await expectStatus(request('GET', '/auth/me', buyer.token), 401);
  await expectStatus(request('GET', '/auth/me', updated.token), 200);
  await expectStatus(login('buyer_lin', longPassword.slice(0, -1) + '_'), 401);
  await expectStatus(login('buyer_lin', longPassword), 200);

  const nextPassword = randomUUID();
  await expectStatus(request('PATCH', `/team/users/${id}/password`, admin.token, { newPassword: nextPassword }), 200);
  await expectStatus(request('GET', '/auth/me', updated.token), 401);
  const afterReset = await (await expectStatus(login('buyer_lin', nextPassword), 200)).json();
  await expectStatus(request('PATCH', `/team/users/${id}/status`, admin.token, { isActive: false }), 200);
  await expectStatus(request('GET', '/auth/me', afterReset.token), 401);
  await expectStatus(login('buyer_lin', nextPassword), 403);
  await expectStatus(request('PATCH', `/team/users/${id}/status`, admin.token, { isActive: true }), 200);
  await expectStatus(request('GET', '/auth/me', afterReset.token), 401);
  await expectStatus(login('buyer_lin', nextPassword), 200);
  await expectStatus(request('PATCH', `/team/users/${admin.user.id}/status`, admin.token, { isActive: false }), 400);
  await expectStatus(request('DELETE', `/team/users/${admin.user.id}`, admin.token), 400);

  const created = await (await expectStatus(request('POST', '/team/users', admin.token, {
    username: 'other_admin', displayName: 'Other admin', password: adminPassword, role: 'admin',
  }), 200)).json();
  const secondAdmin = await (await expectStatus(login('other_admin', adminPassword), 200)).json();
  const race = await Promise.all([
    request('DELETE', `/team/users/${created.user.id}`, admin.token),
    request('DELETE', `/team/users/${admin.user.id}`, secondAdmin.token),
  ]);
  assert.deepEqual(race.map((response) => response.status).sort(), [200, 401]);
  const token = race[0].status === 200 ? admin.token : secondAdmin.token;

  const order: string[] = [];
  const intervals: { start: number; end: number }[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const tasks = Promise.allSettled(['one', 'two', 'three'].map((label, index) => enqueueCollectorTask(label, async () => {
    const start = performance.now();
    order.push(label);
    if (index === 0) await firstGate;
    await delay(10);
    intervals.push({ start, end: performance.now() });
    if (index === 1) throw new Error('expected collector failure');
    return label;
  })));
  try {
    for (const endpoint of ['/collector/status', '/collector/status?probe=true']) {
      const { status } = await (await expectStatus(request('GET', endpoint, token), 200)).json();
      assert.deepEqual(status.queue, { busy: true, pendingCount: 2, currentTask: 'one' });
    }
  } finally {
    releaseFirst();
    await tasks;
  }
  assert.deepEqual((await tasks).map((task) => task.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepEqual(order, ['one', 'two', 'three']);
  assert.ok(intervals[0].end <= intervals[1].start && intervals[1].end <= intervals[2].start);
  assert.deepEqual((await checkCollectorStatus(false)).queue, { busy: false, pendingCount: 0, currentTask: null });

  const { config } = await import('../config.js');
  await fs.writeFile(path.join(config.paths.imagesDir, 'fixture.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const createBackup = () => request('POST', '/system/backup/run', token);
  const { result } = await (await expectStatus(createBackup(), 200)).json();
  assert.equal(result.remoteStatus, 'skipped');
  const archive = path.join(config.backup.localDir, result.file.filename);
  const windowsTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const tar = process.platform === 'win32' && existsSync(windowsTar) ? windowsTar : 'tar';
  const contents = execFileSync(tar, ['-tzf', archive], { encoding: 'utf8', windowsHide: true });
  assert.match(contents, /snapshot\/db-snapshot\.json/);
  assert.match(contents, /snapshot\/images\/fixture\.png/);
  const snapshot = JSON.parse(execFileSync(tar, ['-xOzf', archive, 'snapshot/db-snapshot.json'], { encoding: 'utf8', windowsHide: true }));
  assert.equal(snapshot.metadata.dbMode, 'local_pglite');
  assert.deepEqual(Object.keys(snapshot.tables), [
    'team_users', 'products', 'rank_snapshots', 'similar_review_queue',
    'warehouse_rules', 'monitor_tasks', 'task_logs', 'system_alerts',
    'shop_origin_memory', 'app_settings',
  ]);
  assert.deepEqual(snapshot.metadata.tables, Object.keys(snapshot.tables));
  assert.equal(snapshot.tables.team_users.filter((row: { role: string; is_active: boolean }) => row.role === 'admin' && row.is_active).length, 1);
  const download = await expectStatus(request('GET', '/system/backup/download', token), 200);
  assert.match(download.headers.get('content-disposition') || '', /^attachment;/);
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()).subarray(0, 2), Buffer.from([0x1f, 0x8b]));
  for (const name of ['../../etc/passwd', '..\\..\\test', '/tmp/db', 'compass-backup-x.tar.gz\n']) {
    await expectStatus(request('GET', `/system/backup/download?file=${encodeURIComponent(name)}`, token), 400);
  }
  await expectStatus(createBackup(), 200);
  const status = await (await expectStatus(request('GET', '/system/backup/status', token), 200)).json();
  assert.equal(status.files.length, 1);
  assert.equal(status.schedule.active, false);
  assert.equal(status.lastRun.remoteStatus, 'skipped');
  await expectStatus(request('GET', `/system/backup/download?file=${result.file.filename}`, token), 404);
  assert.deepEqual(await fs.readdir(config.backup.localDir), [status.files[0].filename]);

  console.log('P0 checks passed: authentication, lockout, RBAC, member lifecycle, collector FIFO, backup and download.');
} finally {
  try {
    await app?.close();
  } finally {
    const resolved = await fs.realpath(dataDir);
    if (path.dirname(resolved) === tmpRoot && path.basename(resolved).startsWith('compass-p0-')) {
      await fs.rm(resolved, { recursive: true, force: true });
    }
  }
}
