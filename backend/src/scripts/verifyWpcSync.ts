import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { after, test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { DatabaseQuery } from '../db/database.js';

// Never open the app's disk database or target the real wpc host in this test.
const temporaryRoot = await fs.realpath(os.tmpdir());
const testDataDir = await fs.mkdtemp(path.join(temporaryRoot, 'compass-sync-test-'));
after(async () => {
  const resolved = await fs.realpath(testDataDir);
  if (path.dirname(resolved) === temporaryRoot && path.basename(resolved).startsWith('compass-sync-test-')) {
    await fs.rm(resolved, { recursive: true, force: true });
  }
});
process.env.APP_DATA_DIR = testDataDir;
process.env.APP_ENV_FILE = path.join(testDataDir, 'unused.env');
const { config } = await import('../config.js');
const { closeDatabaseConnection, getDbStatus, queryLocalPglite } = await import('../db/database.js');
const { ensureSchemaAndSeed, SCHEMA_DDL } = await import('../db/schema.js');
const { diagnoseWpcConnection, prepareWpcReconnect, remoteExec, serverProvisionScript } = await import('../db/wpcProvisionService.js');
config.paths.pgliteDir = 'memory://';
config.ssh.host = '';
config.ssh.privateKeyPath = '';
config.ssh.knownHostsPath = '';
config.pg.password = 'test-only-password';

const createTables = async (query: DatabaseQuery) => {
  for (const statement of SCHEMA_DDL.split(';').map((sql) => sql.trim()).filter(Boolean)) await query(statement);
};

function mockRemoteExec(stdout: string[], stderr: string[], code: number): Promise<string> {
  const channel = Object.assign(new EventEmitter(), { stderr: Object.assign(new EventEmitter(), { resume() {} }), end() {} });
  const client = Object.assign(new EventEmitter(), {
    exec(_command: string, callback: (error: null, stream: typeof channel) => void) {
      callback(null, channel);
      for (const chunk of stdout) channel.emit('data', Buffer.from(chunk));
      for (const chunk of stderr) channel.stderr.emit('data', Buffer.from(chunk));
      channel.emit('close', code);
    },
  });
  return remoteExec(client as unknown as Parameters<typeof remoteExec>[0], 'test', 1_000);
}

await test('remote command errors preserve the last stage and redact bounded stderr diagnostics', async () => {
  const verifier = 'SCRAM-SHA-256$4096:c2FsdA==$c3RvcmVk:c2VydmVy';
  const secret = config.pg.password;
  await assert.rejects(mockRemoteExec(
    ['WPC_STAGE:packages\nWPC_STA', 'GE:role_and_database\n', 'x'.repeat(5000)],
    ['old error\n' + 'x'.repeat(3000) + '\n', 'psql failed: ' + secret + '\n', "PASSWORD '" + verifier + "'\n"],
    1,
  ), (error: Error) => {
    assert.match(error.message, /1.*role_and_database.*psql failed/);
    assert.doesNotMatch(error.message, /old error|SCRAM-SHA-256/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
});

await test('remote command errors fall back to stdout without stage markers', async () => {
  await assert.rejects(mockRemoteExec(['WPC_STAGE:packages\nNo match for argument: postgresql-server\n'], [], 1),
    /packages.*No match for argument: postgresql-server/);
  await assert.rejects(mockRemoteExec([], ['x'.repeat(400)], 1), /x{280}$/);
  assert.equal(await mockRemoteExec(['t\n'], ['warning\n'], 0), 't\n');
});

await test('provisioning script covers system and PGDG layouts without forcing an existing listener', () => {
  const script = serverProvisionScript();
  for (const fragment of [
    'find_pg_env()',
    '"$PG_SERVER_BIN" ] && [ -x "$PSQL_BIN" ] && [ -x "$INITDB_BIN"',
    'dnf -y --setopt=skip_if_unavailable=True module reset postgresql',
    '--setopt=skip_if_unavailable=True postgresql-server postgresql-contrib',
    '--disablerepo="*" --enablerepo="*alinux*,*anolis*,*base*,*os*,*updates*,*plus*,*appstream*"',
    '--repofrompath="wpc_alinux_int',
    '--repofrompath="wpc_alinux_pub',
    'for V in 17 16 15; do',
    '/bin/postgresql-' + String.fromCharCode(36) + '{PG_VER}-setup',
    '"$PGDG_SETUP" initdb',
    'systemctl enable --now "$PG_SERVICE"',
    'systemctl reload-or-restart "$PG_SERVICE"',
    '"$PSQL_BIN"',
  ]) assert.ok(script.includes(fragment), 'missing provisioning fragment: ' + fragment);
  assert.match(script, /grep -Eq .*listen_addresses/);
  assert.doesNotMatch(script, /current_setting\('listen_addresses'\).*RAISE EXCEPTION/);
  assert.doesNotMatch(script, /--nogpgcheck/);
});

await test('missing SSH key stops diagnosis before making a connection', async () => {
  const result = await diagnoseWpcConnection();
  assert.equal(result.readyToConnect, false);
  assert.equal(result.needsProvisioning, false);
  assert.deepEqual(result.steps.map((step) => step.status), ['error', 'skipped', 'skipped']);
});

await test('migration preserves all eight tables and precision, is repeatable, and rolls back on failure', async () => {
  const remote = new PGlite();
  const withTransaction = <T>(run: (query: DatabaseQuery) => Promise<T>) => remote.transaction((tx) =>
    run(async <R>(sql: string, params?: any[]) => {
      // PGlite has no advisory locks. The real candidate uses a PostgreSQL transaction.
      if (sql.includes('pg_advisory_xact_lock') || sql.startsWith('LOCK TABLE')) return { rows: [], rowCount: 0 };
      const result = await tx.query<R>(sql, params);
      return { rows: result.rows, rowCount: result.rows.length || (result.affectedRows ?? 0) };
    }));
  try {
    await createTables(queryLocalPglite);
    await queryLocalPglite('ALTER TABLE team_users DROP COLUMN is_active, DROP COLUMN token_version');
    await queryLocalPglite("INSERT INTO team_users (username,display_name,password_hash,role,created_at) VALUES ('admin','Fixture','fixture-hash','admin','2024-03-02 03:04:05.123456+00')");
    await queryLocalPglite("INSERT INTO warehouse_rules (origin_keyword,warehouse_name,priority) VALUES ('A','Local A',21), ('B','Local B',22)");
    await queryLocalPglite("INSERT INTO products (product_id,title,product_url,cost_price,updated_at) VALUES ('local','Local','https://example.invalid/p',123.45,'2024-03-03 03:04:05.012345+00'), ('shared','Local copy','',NULL,DEFAULT)");
    await queryLocalPglite("INSERT INTO rank_snapshots (product_id,snapshot_date,rank_position) VALUES ('local','2024-03-01',3)");
    await queryLocalPglite("INSERT INTO similar_review_queue (candidate_product_id,matched_product_id,similarity_score,candidate_payload) VALUES ('candidate','local',99.01,$1::jsonb)", ['{"id":9007199254740999,"items":["a",null]}']);
    await queryLocalPglite("INSERT INTO monitor_tasks (task_name,brand_keyword,category_path,last_run_at,is_enabled) VALUES ('task','brand','category','2024-03-01 00:00:00.111222+00',FALSE)");
    await queryLocalPglite("INSERT INTO shop_origin_memory (shop_name,origin_city,source,updated_by) VALUES ('shop','Local city','manual','buyer')");
    await queryLocalPglite("INSERT INTO app_settings (setting_key,setting_value,updated_by) VALUES ('similarity_threshold','90','admin')");

    await withTransaction(async (query) => {
      await createTables(query);
      await query("INSERT INTO products (product_id,title,product_url) VALUES ('shared','Remote copy','')");
      await query("INSERT INTO warehouse_rules (origin_keyword,warehouse_name,priority) VALUES ('A','Remote A',90)");
      await query("INSERT INTO system_alerts (alert_type,title,detail) VALUES ('db_fallback','','')");
      await query("INSERT INTO shop_origin_memory (shop_name,origin_city) VALUES ('shop','Old city')");
      await query("INSERT INTO app_settings (setting_key,setting_value) VALUES ('similarity_threshold','85')");
    });

    const status = getDbStatus();
    await assert.rejects(withTransaction((query) => prepareWpcReconnect(async <R>(sql: string, params?: any[]) => {
      if (sql.startsWith('INSERT INTO app_settings')) throw new Error('simulated migration failure');
      return query<R>(sql, params);
    })), /simulated migration failure/);
    assert.equal((await remote.query("SELECT 1 FROM products WHERE product_id='local'")).rows.length, 0);
    assert.equal((await remote.query<{ is_read: boolean }>('SELECT is_read FROM system_alerts')).rows[0].is_read, false);
    assert.deepEqual((await remote.query('SELECT origin_city FROM shop_origin_memory')).rows, [{ origin_city: 'Old city' }]);

    assert.deepEqual(await withTransaction(prepareWpcReconnect), { users: 1, warehouseRules: 2, products: 1, snapshots: 1, reviews: 1, tasks: 1 });
    assert.deepEqual(await withTransaction((query) => prepareWpcReconnect(async <R>(sql: string, params?: any[]) => {
      const result = await query<R>(sql, params);
      if (/^INSERT INTO (shop_origin_memory|app_settings) /.test(sql)) assert.equal(result.rowCount, 0);
      return result;
    })), { users: 0, warehouseRules: 0, products: 0, snapshots: 0, reviews: 0, tasks: 0 });
    assert.deepEqual((await remote.query('SELECT shop_name, origin_city, source, updated_by FROM shop_origin_memory')).rows,
      [{ shop_name: 'shop', origin_city: 'Local city', source: 'manual', updated_by: 'buyer' }]);
    assert.deepEqual((await remote.query('SELECT setting_key, setting_value, updated_by FROM app_settings')).rows,
      [{ setting_key: 'similarity_threshold', setting_value: '90', updated_by: 'admin' }]);
    assert.deepEqual(getDbStatus(), status);
    for (const [sql, expected] of [
      ["SELECT password_hash, is_active, token_version, extract(microseconds FROM created_at)::text AS micros FROM team_users WHERE username='admin'", [{ password_hash: 'fixture-hash', is_active: true, token_version: 1, micros: '5123456' }]],
      ['SELECT warehouse_name, priority FROM warehouse_rules ORDER BY origin_keyword', [{ warehouse_name: 'Local A', priority: 21 }, { warehouse_name: 'Local B', priority: 22 }]],
      ['SELECT title FROM products ORDER BY product_id', [{ title: 'Local' }, { title: 'Remote copy' }]],
      ['SELECT rank_position FROM rank_snapshots', [{ rank_position: 3 }]],
      ["SELECT candidate_payload->>'id' AS id FROM similar_review_queue", [{ id: '9007199254740999' }]],
      ['SELECT is_enabled, extract(microseconds FROM last_run_at)::text AS micros FROM monitor_tasks', [{ is_enabled: false, micros: '111222' }]],
      ['SELECT is_read FROM system_alerts', [{ is_read: true }]],
    ] as const) assert.deepEqual((await remote.query(sql)).rows, expected);
    assert.equal((await queryLocalPglite('SELECT * FROM products')).rowCount, 2);
    await queryLocalPglite('ALTER TABLE team_users ADD COLUMN is_active BOOLEAN, ADD COLUMN token_version INTEGER');
    await queryLocalPglite(`INSERT INTO team_users (username, display_name, password_hash, is_active, token_version)
      VALUES ('disabled_member', 'Fixture', 'fixture-hash', FALSE, 7)`);
    await ensureSchemaAndSeed(queryLocalPglite);
    assert.deepEqual((await queryLocalPglite(`SELECT is_active, token_version FROM team_users WHERE username = 'admin'`)).rows,
      [{ is_active: true, token_version: 1 }]);
    assert.equal((await withTransaction(prepareWpcReconnect)).users, 1);
    assert.deepEqual((await remote.query(`SELECT is_active, token_version FROM team_users WHERE username = 'disabled_member'`)).rows,
      [{ is_active: false, token_version: 7 }]);
  } finally {
    await closeDatabaseConnection();
    await remote.close();
  }
});
