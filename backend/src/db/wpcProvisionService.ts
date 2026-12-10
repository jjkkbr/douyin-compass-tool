import { execFile } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { promisify, stripVTControlCharacters } from 'node:util';
import fs from 'node:fs';
import { config } from '../config.js';
import {
  type DatabaseQuery,
  type DbStatus,
  checkWpcDatabaseAuth,
  openWpcSshConnection,
  queryLocalPglite,
  reconnectRemoteDatabase,
  safeDatabaseError,
} from './database.js';
import { ensureSchemaAndSeed } from './schema.js';
import { reloadSchedulerJobs } from '../services/schedulerService.js';

const execFileAsync = promisify(execFile);

export interface WpcDiagStep {
  key: 'local_network' | 'ssh_auth' | 'remote_postgres';
  title: string;
  status: 'ok' | 'warning' | 'error' | 'skipped';
  detail: string;
}

export interface WpcDiagnosisResult {
  overallOk: boolean;
  readyToConnect: boolean;
  needsProvisioning: boolean;
  tunAdapterDetected: string | null;
  steps: WpcDiagStep[];
  remediationGuide: string[];
}

export interface ProvisionSyncResult {
  database: DbStatus;
  migratedCounts: {
    users: number;
    warehouseRules: number;
    products: number;
    snapshots: number;
    reviews: number;
    tasks: number;
  };
  logs: string[];
}

export type MigrationCounts = ProvisionSyncResult['migratedCounts'];
let isProvisioning = false;

export async function detectActiveTunAdapters(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-NetAdapter | Where-Object { $_.Status -eq \'Up\' } | Select-Object Name, InterfaceDescription | ConvertTo-Json -Compress',
    ], { timeout: 4_000, windowsHide: true, encoding: 'utf8' });
    const text = stdout.trim();
    if (!text) return null;
    const adapters = JSON.parse(text) as Array<{ Name?: string; InterfaceDescription?: string }> | { Name?: string; InterfaceDescription?: string };
    for (const adapter of Array.isArray(adapters) ? adapters : [adapters]) {
      const name = adapter.Name || '';
      const description = adapter.InterfaceDescription || '';
      if (/^vEthernet\s*\(WSL\)/i.test(name)) continue;
      if (/meta|clash|mihomo|sing-?tun|wintun|v2ray|tun/i.test(name + ' ' + description)) {
        return description && description.toLowerCase() !== name.toLowerCase()
          ? name + ' (' + description + ')'
          : name || description;
      }
    }
  } catch {
    return null;
  }
  return null;
}

type WpcSshClient = Awaited<ReturnType<typeof openWpcSshConnection>>;

const stagePattern = /^WPC_STAGE:(\w+)\r?$/;

function diagnosticTail(limit: number) {
  let tail = '';
  let clipped = false;
  return {
    append(text: string) {
      tail += text;
      if (tail.length <= limit) return;
      const start = tail.length - limit;
      clipped = tail[start - 1] !== '\n';
      tail = tail.slice(start);
    },
    read() {
      // Drop a potentially clipped first line rather than leak a partial credential.
      if (!clipped) return tail;
      const newline = tail.indexOf('\n');
      return newline < 0 ? '' : tail.slice(newline + 1);
    },
  };
}

export function remoteExec(client: WpcSshClient, command: string, timeout: number, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    let settled = false;
    const stdoutDiagnostics = diagnosticTail(4096);
    const stderrBuf = diagnosticTail(2048);
    let stage = '未知';
    let partialLine = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const collectStdout = (text: string) => {
      output = (output + text).slice(-4096);
      stdoutDiagnostics.append(text);
      const lines = (partialLine + text).split('\n');
      partialLine = lines.pop() ?? '';
      if (partialLine.length > 128) partialLine = '…';
      for (const line of lines) stage = stagePattern.exec(line)?.[1] ?? stage;
    };
    const timer = setTimeout(() => {
      finish(new Error('远程命令执行超时'));
      client.destroy();
    }, timeout);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.removeListener('close', onClose);
      if (error) reject(error);
      else resolve(output);
    };
    const onClose = () => finish(new Error('远程命令执行期间 SSH 隧道已断开'));
    client.once('close', onClose);
    client.exec(command, (error, stream) => {
      if (error) return finish(error);
      stream.on('data', (chunk: Buffer) => collectStdout(stdoutDecoder.write(chunk)));
      stream.stderr.on('data', (chunk: Buffer) => {
        stderrBuf.append(stderrDecoder.write(chunk));
      });
      stream.on('error', finish);
      stream.once('close', (code: number | null) => {
        collectStdout(stdoutDecoder.end());
        if (code === 0) return finish();
        stage = stagePattern.exec(partialLine)?.[1] ?? stage;
        stderrBuf.append(stderrDecoder.end());
        const lines = (text: string) => stripVTControlCharacters(text).split(/\r?\n/).map((line) => line.trim())
          .filter((line) => line && !stagePattern.test(line));
        const stderrLines = lines(stderrBuf.read());
        const rawDetail = (stderrLines.length ? stderrLines : lines(stdoutDiagnostics.read())).slice(-3).join(' | ');
        const detail = safeDatabaseError(new Error(rawDetail))
          .replace(/SCRAM-SHA-256\$[^\s'\"]+/gi, '[已脱敏]')
          .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/?#@]+@/gi, '$1[已脱敏]@')
          .replace(/[\x00-\x1f\x7f]/g, ' ').slice(-280);
        finish(new Error('远程命令未成功' + (typeof code === 'number' ? '（退出码 ' + code + '）' : '')
          + '，阶段：' + stage + (detail ? ' — ' + detail : '')));
      });
      stream.end(input);
    });
  });
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

const pgVersions = '17 16 15';
const pgLayout = [
  'use_pg_layout() {',
  '  PG_VER=$1',
  '  PG_SERVICE=postgresql; PG_BIN_DIR=/usr/bin; PGDATA=/var/lib/pgsql/data',
  '  if [ "$PG_VER" != system ]; then',
  '    PG_SERVICE="postgresql-$PG_VER"; PG_BIN_DIR="/usr/pgsql-$PG_VER/bin"; PGDATA="/var/lib/pgsql/$PG_VER/data"',
  '  fi',
  '  PG_SERVER_BIN="$PG_BIN_DIR/postgres"; PSQL_BIN="$PG_BIN_DIR/psql"; INITDB_BIN="$PG_BIN_DIR/initdb"',
  '}',
].join('\n');

async function inspectRemotePostgres(client: WpcSshClient): Promise<boolean> {
  const sql = "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db')";
  const command = [
    pgLayout,
    'SQL_PORT=' + shellQuote(String(config.pg.port)),
    'check_db() {',
    '  ' + (config.ssh.username === 'root' ? 'runuser -u postgres -- ' : '')
      + '"$PSQL_BIN" -XqAtw -v ON_ERROR_STOP=1 -p "$SQL_PORT" -d postgres -v db='
      + shellQuote(config.pg.database) + ' -f - "$@"',
    '}',
    'for V in system ' + pgVersions + '; do',
    '  use_pg_layout "$V"',
    '  if [ -x "$PSQL_BIN" ] && systemctl is-active --quiet "$PG_SERVICE"; then check_db; exit $?; fi',
    'done',
    'for PSQL_BIN in "$(command -v psql)" /usr/pgsql-*/bin/psql; do',
    '  [ -x "$PSQL_BIN" ] || continue',
    '  PG_ISREADY="${PSQL_BIN%/*}/pg_isready"',
    '  [ -x "$PG_ISREADY" ] || continue',
    '  if "$PG_ISREADY" -q -t 1 -p "$SQL_PORT"; then check_db; exit $?; fi',
    '  if "$PG_ISREADY" -q -t 1 -p "$SQL_PORT" -h 127.0.0.1; then check_db -h 127.0.0.1; exit $?; fi',
    'done',
    'printf "f\\n"',
  ].join('\n');
  const result = (await remoteExec(client, command, 8_000, sql + ';\n')).trim();
  if (result !== 't' && result !== 'f') throw new Error('无法确认远程数据库是否存在');
  return result === 't';
}

export async function diagnoseWpcConnection(): Promise<WpcDiagnosisResult> {
  const keyExists = fs.existsSync(config.ssh.privateKeyPath);
  const tunAdapterDetected = await detectActiveTunAdapters();
  const target = config.ssh.host + ':' + config.ssh.port;
  const result: WpcDiagnosisResult = {
    overallOk: false, readyToConnect: false, needsProvisioning: false, tunAdapterDetected, remediationGuide: [],
    steps: [
      { key: 'local_network', title: '本机网络与 SSH 凭据', status: 'ok', detail: 'SSH 私钥文件存在，未识别到活动 TUN 网卡。' },
      { key: 'ssh_auth', title: 'SSH 握手与登录', status: 'skipped', detail: '尚未完成 SSH 验证。' },
      { key: 'remote_postgres', title: '远程 PostgreSQL 与密码认证', status: 'skipped', detail: 'SSH 登录未完成，未检查 PostgreSQL。' },
    ],
  };
  const [network, ssh, postgres] = result.steps;
  if (tunAdapterDetected) Object.assign(network, { status: 'warning', detail: '检测到活动虚拟网卡：' + tunAdapterDetected });
  if (!keyExists) {
    Object.assign(network, { status: 'error', detail: 'SSH 私钥文件不存在，请检查 SSH_PRIVATE_KEY_PATH。' });
    return result;
  }
  let client: WpcSshClient | undefined;
  try {
    client = await openWpcSshConnection();
    Object.assign(ssh, { status: 'ok', detail: 'SSH 已成功登录 ' + config.ssh.host + '（已验证主机密钥）。' });
    Object.assign(network, { status: 'ok', detail: tunAdapterDetected
      ? '检测到活动虚拟网卡 ' + tunAdapterDetected + '，本次 SSH 握手未受阻。' : '本机可访问目标 SSH 服务。' });
    try {
      if (!await inspectRemotePostgres(client)) {
        result.needsProvisioning = true;
        Object.assign(postgres, { status: 'warning', detail: 'PostgreSQL 服务未运行或目标数据库 ' + config.pg.database + ' 尚未创建。' });
        return result;
      }
    } catch (error) {
      Object.assign(postgres, { status: 'error', detail: '无法确认 PostgreSQL 服务或目标数据库：' + safeDatabaseError(error) });
      return result;
    }
    try {
      await checkWpcDatabaseAuth(client);
    } catch (error) {
      Object.assign(postgres, { status: 'error', detail: '服务和数据库存在，但应用无法通过 SSH 隧道登录 PostgreSQL：' + safeDatabaseError(error) });
      result.remediationGuide.push('请核对应用数据库账号、密码及 PostgreSQL 监听端口。');
      return result;
    }
    Object.assign(postgres, { status: 'ok', detail: 'PostgreSQL 服务、目标库和应用登录均已验证。' });
    result.overallOk = result.readyToConnect = true;
  } catch (error) {
    const reason = safeDatabaseError(error);
    const dropped = /before handshake|closed by remote host|ECONNRESET|ETIMEDOUT|timed out.*handshake/i.test(reason);
    Object.assign(ssh, { status: 'error', detail: '连接 ' + target + (dropped ? ' 在 SSH 握手阶段断开或超时：' : ' 失败：') + reason });
    if (dropped && tunAdapterDetected) {
      result.remediationGuide.push(
        '检测到「' + tunAdapterDetected + '」，代理可能拦截了发往 ' + target + ' 的 SSH 流量。仅凭网卡状态不能确认拦截。',
        '在 Clash / Mihomo 中切换到规则模式；或为配置的 SSH 主机添加直连规则；或临时关闭 TUN 模式。',
        '调整后无需重启工具，点击「重新检测连接」。',
      );
    } else if (/host key|主机密钥|已知主机/i.test(reason)) {
      result.remediationGuide.push('请通过可信渠道核对服务器主机公钥和 SSH_KNOWN_HOSTS_PATH。工具不会自动接受新公钥。');
    } else {
      result.remediationGuide.push('请检查 SSH 用户和私钥配置，并确认服务器安全组与当前网络允许访问 ' + target + '。');
    }
  } finally {
    client?.end();
  }
  return result;
}

const legacyUserColumns: Record<string, string> = {
  is_active: `COALESCE(to_jsonb(team_users)->>'is_active', 'true')`,
  token_version: `COALESCE(to_jsonb(team_users)->>'token_version', '1')`,
};

async function readLocalRows(table: string, columns: string[]): Promise<Record<string, string | null>[]> {
  try {
    // Round-trip dates, timestamps, numeric and JSONB through text without JS losing precision.
    const select = columns.map((column) => {
      // Reconnect can sync from a local table which predates the account migration.
      const fallback = table === 'team_users' ? legacyUserColumns[column] : undefined;
      return (fallback ?? column + '::text') + ' AS ' + column;
    }).join(', ');
    return (await queryLocalPglite<Record<string, string | null>>('SELECT ' + select + ' FROM ' + table + ' ORDER BY id ASC')).rows;
  } catch (error) {
    if ((error as { code?: string })?.code === '42P01') return [];
    throw error;
  }
}

async function insertRows(query: DatabaseQuery, table: string, columns: string[], conflict: string): Promise<number> {
  const rows = await readLocalRows(table, columns);
  let inserted = 0;
  const batchSize = 250;
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const parameters: any[] = [];
    const values = rows.slice(offset, offset + batchSize).map((row) => '(' + columns.map((column) => {
      const value = row[column];
      let cast = '';
      if (column === 'is_active') {
        parameters.push(Boolean(value === 'true' || value === 't'));
        cast = '::boolean';
      } else if (column === 'token_version') {
        parameters.push(Number(value));
        cast = '::integer';
      } else {
        parameters.push(value);
        if (column === 'candidate_payload') cast = '::jsonb';
      }
      return '$' + parameters.length + cast;
    }).join(', ') + ')');
    const result = await query('INSERT INTO ' + table + ' (' + columns.join(', ') + ') VALUES '
      + values.join(', ') + ' ' + conflict, parameters);
    inserted += result.rowCount;
  }
  return inserted;
}

async function syncMonitorTasks(query: DatabaseQuery): Promise<number> {
  const columns = ['task_name', 'brand_keyword', 'category_path', 'rank_type', 'time_range', 'top_n', 'cron_expr',
    'is_enabled', 'last_run_at', 'created_by', 'created_at'];
  const rows = await readLocalRows('monitor_tasks', columns);
  if (rows.length) await query('LOCK TABLE monitor_tasks IN SHARE ROW EXCLUSIVE MODE');
  let inserted = 0;
  for (const row of rows) {
    const result = await query(
      'INSERT INTO monitor_tasks (task_name, brand_keyword, category_path, rank_type, time_range, top_n, cron_expr, is_enabled, last_run_at, created_by, created_at) '
      + 'SELECT $1::varchar, $2::varchar, $3::varchar, $4, $5, $6, $7, $8, $9, $10, $11 '
      + 'WHERE NOT EXISTS (SELECT 1 FROM monitor_tasks WHERE task_name = $1 AND brand_keyword = $2 AND category_path = $3)',
      [
        row.task_name,
        row.brand_keyword,
        row.category_path,
        row.rank_type,
        row.time_range,
        Number(row.top_n),
        row.cron_expr,
        row.is_enabled === 'true' || row.is_enabled === 't',
        row.last_run_at,
        row.created_by,
        row.created_at,
      ],
    );
    inserted += result.rowCount;
  }
  return inserted;
}

export async function syncLocalPgliteDataToActiveRemote(query: DatabaseQuery): Promise<MigrationCounts> {
  const users = await insertRows(query, 'team_users', [
    'username', 'display_name', 'password_hash', 'role', 'is_active', 'token_version', 'created_at',
  ], 'ON CONFLICT (username) DO NOTHING');
  const warehouseRules = await insertRows(query, 'warehouse_rules', ['origin_keyword', 'warehouse_name', 'priority', 'created_at'],
    'ON CONFLICT (origin_keyword) DO UPDATE SET warehouse_name = EXCLUDED.warehouse_name, priority = EXCLUDED.priority WHERE (warehouse_rules.warehouse_name, warehouse_rules.priority) IS DISTINCT FROM (EXCLUDED.warehouse_name, EXCLUDED.priority)');
  const products = await insertRows(query, 'products',
    ['product_id', 'register_date', 'brand_keyword', 'category_path', 'rank_type', 'title', 'image_url',
      'image_local_path', 'image_phash', 'image_color_sig', 'product_url', 'shop_name', 'price_text',
      'sales_7d_exact', 'sales_range_text', 'gmv_range_text', 'origin_city', 'warehouse', 'cost_price',
      'style_code', 'buyer_name', 'status', 'remark', 'created_by', 'created_at', 'updated_at'],
    'ON CONFLICT (product_id) DO NOTHING');
  const snapshots = await insertRows(query, 'rank_snapshots',
    ['product_id', 'snapshot_date', 'rank_type', 'time_range', 'rank_position', 'sales_range_text', 'gmv_range_text', 'created_at'],
    'ON CONFLICT (product_id, snapshot_date, rank_type) DO NOTHING');
  const reviews = await insertRows(query, 'similar_review_queue',
    ['candidate_product_id', 'matched_product_id', 'similarity_score', 'candidate_payload', 'review_status', 'reviewed_by', 'reviewed_at', 'created_at'],
    'ON CONFLICT (candidate_product_id) DO NOTHING');
  const tasks = await syncMonitorTasks(query);
  await insertRows(query, 'shop_origin_memory', ['shop_name', 'origin_city', 'source', 'updated_by', 'updated_at'],
    `ON CONFLICT (shop_name) DO UPDATE SET origin_city = EXCLUDED.origin_city, source = EXCLUDED.source,
       updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
     WHERE (shop_origin_memory.origin_city, shop_origin_memory.source, shop_origin_memory.updated_by, shop_origin_memory.updated_at)
        IS DISTINCT FROM (EXCLUDED.origin_city, EXCLUDED.source, EXCLUDED.updated_by, EXCLUDED.updated_at)`);
  await insertRows(query, 'app_settings', ['setting_key', 'setting_value', 'updated_by', 'updated_at'],
    `ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value,
       updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
     WHERE (app_settings.setting_value, app_settings.updated_by, app_settings.updated_at)
        IS DISTINCT FROM (EXCLUDED.setting_value, EXCLUDED.updated_by, EXCLUDED.updated_at)`);
  return { users, warehouseRules, products, snapshots, reviews, tasks };
}

const fallbackAlertsSql = "UPDATE system_alerts SET is_read = TRUE WHERE alert_type = 'db_fallback' AND NOT is_read";

export async function finishWpcReconnect(): Promise<void> {
  try {
    await queryLocalPglite(fallbackAlertsSql);
  } catch (error) {
    if ((error as { code?: string })?.code !== '42P01') throw error;
  } finally {
    await reloadSchedulerJobs();
  }
}

export async function prepareWpcReconnect(query: DatabaseQuery, sync = true): Promise<MigrationCounts> {
  let counts: MigrationCounts = { users: 0, warehouseRules: 0, products: 0, snapshots: 0, reviews: 0, tasks: 0 };
  await query('SELECT pg_advisory_xact_lock(1835364724, 1)');
  await ensureSchemaAndSeed(query, undefined, async () => {
    if (sync) counts = await syncLocalPgliteDataToActiveRemote(query);
  });
  if (sync) await query(fallbackAlertsSql);
  return counts;
}

function sqlLiteral(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

function passwordVerifier(password: string): string {
  const salt = randomBytes(16);
  const iterations = 4096;
  // PostgreSQL applies SASLprep before SCRAM; restrict provisioning to unambiguous ASCII passwords.
  if (!/^[\x20-\x7e]+$/.test(password)) throw new Error('PG_PASSWORD 必须是非空的可打印 ASCII 字符串');
  const saltedPassword = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest('base64');
  const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest('base64');
  return 'SCRAM-SHA-256$' + iterations + ':' + salt.toString('base64') + '$' + storedKey + ':' + serverKey;
}

export function serverProvisionScript(): string {
  const { database, user, password } = config.pg;
  if ([database, user].some((name) => !name || Buffer.byteLength(name) > 63 || /[\x00-\x1f\x7f]/.test(name))) {
    throw new Error('PG_DATABASE 和 PG_USER 必须为 1 到 63 字节且不能包含控制字符');
  }
  if (/^(postgres|template[01])$/i.test(database) || /^postgres$|^pg_/i.test(user)) {
    throw new Error('请为应用配置专用 PostgreSQL 数据库和角色，不能使用系统库或保留角色');
  }
  if (!['127.0.0.1', '::1', 'localhost'].includes(config.pg.host) || config.pg.port !== 5432) {
    throw new Error('自动初始化只支持 SSH 服务端回环地址的 PostgreSQL 默认端口 5432');
  }
  const db = sqlLiteral(database);
  const role = sqlLiteral(user);
  const verifier = sqlLiteral(passwordVerifier(password));
  const hbaQuote = (value: string) => '"' + value.replaceAll('"', '""') + '"';
  const hba = 'host ' + hbaQuote(database) + ' ' + hbaQuote(user) + ' ';
  return [
    'set -euo pipefail',
    'umask 077',
    'echo WPC_STAGE:packages',
    pgLayout,
    'find_pg_env() {',
    '  preferred=',
    '  for V in system ' + pgVersions + '; do',
    '    use_pg_layout "$V"',
    '    if [ -x "$PG_SERVER_BIN" ] && [ -x "$PSQL_BIN" ] && [ -x "$INITDB_BIN" ]; then',
    '      if systemctl is-active --quiet "$PG_SERVICE"; then return 0; fi',
    '      if [ -z "$preferred" ]; then preferred="$V"; fi',
    '    fi',
    '  done',
    '  if [ -n "$preferred" ]; then use_pg_layout "$preferred"; return 0; fi',
    '  return 1',
    '}',
    'if ! find_pg_env; then',
    '  dnf -y --setopt=skip_if_unavailable=True module reset postgresql || true',
    '  dnf install -y --setopt=skip_if_unavailable=True postgresql-server postgresql-contrib || true',
    '  if ! find_pg_env; then',
    '    dnf install -y --disablerepo="*" --enablerepo="*alinux*,*anolis*,*base*,*os*,*updates*,*plus*,*appstream*" --disableexcludes=all --setopt=skip_if_unavailable=True postgresql-server postgresql || true',
    '  fi',
    '  if ! find_pg_env; then',
    '    ARCH=$(uname -m)',
    '    dnf install -y --repofrompath="wpc_alinux_int,http://mirrors.cloud.aliyuncs.com/alinux/4/os/${ARCH}/os/" --repo=wpc_alinux_int --disableexcludes=all --setopt=skip_if_unavailable=True postgresql-server postgresql ||',
    '      dnf install -y --repofrompath="wpc_alinux_pub,https://mirrors.aliyun.com/alinux/4/os/${ARCH}/os/" --repo=wpc_alinux_pub --disableexcludes=all --setopt=skip_if_unavailable=True postgresql-server postgresql || true',
    '  fi',
    '  if ! find_pg_env; then',
    '    for V in 17 16 15; do dnf install -y --setopt=skip_if_unavailable=True "postgresql${V}-server" "postgresql${V}" && break || true; done',
    '  fi',
    'fi',
    'if ! find_pg_env; then',
    '  printf "PostgreSQL server/client binaries are still unavailable\\n" >&2',
    '  cat /etc/os-release | head -n 4 >&2',
    '  dnf repolist 2>&1 | tail -n 10 >&2 || true',
    '  exit 1',
    'fi',
    'PG_PORT=5432',
    'echo WPC_STAGE:initdb',
    'if [ ! -f "$PGDATA/PG_VERSION" ]; then',
    '  PGDG_SETUP="/usr/pgsql-${PG_VER}/bin/postgresql-${PG_VER}-setup"',
    '  if [ "$PG_VER" != system ] && [ -x "$PGDG_SETUP" ]; then',
    '    PGDATA="$PGDATA" "$PGDG_SETUP" initdb',
    '  elif command -v postgresql-setup >/dev/null; then',
    '    PGDATA="$PGDATA" postgresql-setup --initdb',
    '  else',
    '    if [ ! -x "$INITDB_BIN" ]; then echo "PostgreSQL initdb binary is unavailable at $INITDB_BIN" >&2; exit 1; fi',
    '    mkdir -p "$PGDATA" && chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA"',
    '    runuser -u postgres -- "$INITDB_BIN" -D "$PGDATA"',
    '  fi',
    'fi',
    'echo WPC_STAGE:configure',
    'HBA="$PGDATA/pg_hba.conf"',
    'TMP=$(mktemp "$PGDATA/pg_hba.conf.XXXXXX")',
    'trap \'rm -f -- "$TMP"\' EXIT',
    'HBA_RULES=$(printf \'%s\\n\' ' + shellQuote(hba + '127.0.0.1/32 scram-sha-256') + ' ' + shellQuote(hba + '::1/128 scram-sha-256') + ')',
    '{ printf \'%s\\n\' \'# BEGIN douyin-compass loopback authentication\' "$HBA_RULES" \'# END douyin-compass loopback authentication\';',
    '  sed \'/^# BEGIN douyin-compass loopback authentication$/,/^# END douyin-compass loopback authentication$/d\' "$HBA"; } > "$TMP"',
    'if ! cmp -s "$TMP" "$HBA"; then',
    '  if [ ! -e "$HBA.douyin-compass.bak" ]; then cp -a -- "$HBA" "$HBA.douyin-compass.bak"; fi',
    '  chown --reference="$HBA" "$TMP"; chmod --reference="$HBA" "$TMP"; mv -- "$TMP" "$HBA"',
    '  if command -v restorecon >/dev/null; then restorecon "$HBA"; fi',
    'fi',
    'CONF="$PGDATA/postgresql.conf"',
    'if ! grep -Eq \'^[[:space:]]*listen_addresses[[:space:]]*=\' "$CONF"; then',
    '  if [ ! -e "$CONF.douyin-compass.bak" ]; then cp -a -- "$CONF" "$CONF.douyin-compass.bak"; fi',
    '  printf "\\nlisten_addresses = \'localhost\'\\n" >> "$CONF"',
    'fi',
    'echo WPC_STAGE:service',
    'systemctl enable --now "$PG_SERVICE"',
    'systemctl reload-or-restart "$PG_SERVICE"',
    'psql_as_postgres() { runuser -u postgres -- "$PSQL_BIN" -Xq -v ON_ERROR_STOP=1 -p "$PG_PORT" "$@"; }',
    'echo WPC_STAGE:role_and_database',
    'psql_as_postgres -d postgres <<\'WPC_SQL\'',
    'SET standard_conforming_strings = on;',
    'SET log_statement = none;',
    'SET log_min_duration_statement = -1;',
    "SELECT format('CREATE ROLE %I LOGIN', " + role + ') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = ' + role + ') \\gexec',
    "SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', " + role + ', ' + verifier + ') \\gexec',
    "SELECT format('CREATE DATABASE %I OWNER %I', " + db + ', ' + role + ') WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = ' + db + ') \\gexec',
    "SELECT format('GRANT CONNECT ON DATABASE %I TO %I', " + db + ', ' + role + ') \\gexec',
    'WPC_SQL',
    'echo WPC_STAGE:schema_grants',
    'psql_as_postgres -d ' + shellQuote(database) + ' <<\'WPC_SQL\'',
    'SET standard_conforming_strings = on;',
    "SELECT format('GRANT USAGE, CREATE ON SCHEMA public TO %I', " + role + ') \\gexec',
    "SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', " + role + ') \\gexec',
    "SELECT format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', " + role + ') \\gexec',
    'WPC_SQL',
    '',
  ].join('\n');
}

async function runProvisioningScript(): Promise<void> {
  const script = serverProvisionScript();
  const client = await openWpcSshConnection();
  try {
    await remoteExec(client, 'bash -s', 300_000, script);
  } finally {
    client.end();
  }
}

export async function reconnectAndSyncWpcDatabase(sync = true, provision = false): Promise<ProvisionSyncResult> {
  let migratedCounts: MigrationCounts = { users: 0, warehouseRules: 0, products: 0, snapshots: 0, reviews: 0, tasks: 0 };
  const logs: string[] = [];
  const database = await reconnectRemoteDatabase({
    forceSsh: provision,
    beforeConnect: provision ? async () => {
      await runProvisioningScript();
      logs.push('远程 PostgreSQL 服务、回环 SCRAM-SHA-256 认证和应用角色已配置。');
    } : undefined,
    prepare: async (query) => { migratedCounts = await prepareWpcReconnect(query, sync); },
    afterConnect: sync ? finishWpcReconnect : reloadSchedulerJobs,
  });
  if (sync) logs.push('同步事务已提交，原有本地记录已保留。');
  return { database, migratedCounts, logs };
}

export async function provisionAndSyncWpcDatabase(): Promise<ProvisionSyncResult> {
  if (isProvisioning) throw new Error('正在初始化并同步 wpc 数据库，请稍后重试');
  isProvisioning = true;
  try {
    return await reconnectAndSyncWpcDatabase(true, true);
  } finally {
    isProvisioning = false;
  }
}
