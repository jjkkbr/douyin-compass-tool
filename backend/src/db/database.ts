import fs from 'node:fs';
import net from 'node:net';
import { createHmac } from 'node:crypto';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { Client as SshClient } from 'ssh2';
import { config } from '../config.js';

const { Pool } = pg;

export interface QueryResult<T = any> {
  rows: T[];
  rowCount: number;
}

export type DatabaseQuery = <T = any>(sql: string, params?: any[]) => Promise<QueryResult<T>>;

export interface DbStatus {
  activeMode: 'remote_ssh_pg' | 'remote_direct_pg' | 'local_pglite_fallback' | 'local_pglite';
  configuredMode: string;
  remoteTarget: string;
  connected: boolean;
  fallbackReason?: string;
}

interface Candidate {
  pool: pg.Pool;
  client?: SshClient;
  server?: net.Server;
  sockets: Set<net.Socket>;
  status: DbStatus;
  closed: boolean;
}

interface ReconnectOptions {
  forceSsh?: boolean;
  beforeConnect?: () => Promise<void>;
  prepare?: (query: DatabaseQuery) => Promise<void>;
  afterConnect?: () => Promise<void>;
}

let activeCandidate: Candidate | null = null;
let pgliteInstance: PGlite | null = null;
let localOpening: Promise<PGlite> | undefined;
let openingFallback: Promise<void> | undefined;
let migrationBarrier: Promise<void> | undefined;
let queriesInFlight = 0;
let drainQueries: (() => void) | undefined;
let changingDatabase = false;
let reconnectTimer: NodeJS.Timeout | undefined;
let prepareFallback: ((query: DatabaseQuery) => Promise<void>) | undefined;
let afterFallback: (() => Promise<void>) | undefined;

let currentStatus: DbStatus = {
  activeMode: 'local_pglite', configuredMode: config.dbMode,
  remoteTarget: config.ssh.host + ' -> ' + config.pg.database, connected: false,
};

function makeHostVerifier(host: string, port: number): (key: Buffer) => boolean {
  let lines: string;
  try {
    lines = fs.readFileSync(config.ssh.knownHostsPath, 'utf8');
  } catch {
    throw new Error('无法读取 SSH 已知主机记录，请检查 SSH_KNOWN_HOSTS_PATH');
  }
  const names = [port === 22 ? host : '[' + host + ']:' + port];
  const known: string[] = [];
  const revoked = new Set<string>();
  for (const line of lines.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    const marker = fields[0].startsWith('@') ? fields.shift() : undefined;
    const [hostnames, algorithm, encodedKey] = fields;
    if (!hostnames || !algorithm || !encodedKey || hostnames.startsWith('#')) continue;
    const matched = hostnames.split(',').some((name) => {
      if (!name.startsWith('|1|')) return names.some((candidate) => name.toLowerCase() === candidate.toLowerCase());
      const [, , salt, digest] = name.split('|');
      return !!salt && names.some((candidate) => createHmac('sha1', Buffer.from(salt, 'base64')).update(candidate).digest('base64') === digest);
    });
    if (matched) {
      if (marker === '@revoked') revoked.add(encodedKey);
      else if (!marker) known.push(encodedKey);
    }
  }
  if (!known.length) throw new Error('SSH 已知主机记录没有目标主机的公钥');
  return (key) => {
    const actual = key.toString('base64');
    return known.includes(actual) && !revoked.has(actual);
  };
}

export async function openWpcSshConnection(): Promise<SshClient> {
  if (!fs.existsSync(config.ssh.privateKeyPath)) throw new Error('SSH 私钥文件不存在');
  const hostVerifier = makeHostVerifier(config.ssh.host, config.ssh.port);
  const client = new SshClient();
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('ETIMEDOUT: SSH 连接或握手超时')), 10_000);
      client.once('ready', resolve);
      client.on('error', reject);
      client.once('close', () => reject(new Error('Connection lost before handshake')));
      let privateKey: Buffer;
      try {
        privateKey = fs.readFileSync(config.ssh.privateKeyPath);
      } catch {
        reject(new Error('无法读取 SSH 私钥文件'));
        return;
      }
      client.connect({
        host: config.ssh.host,
        port: config.ssh.port,
        username: config.ssh.username,
        privateKey,
        hostVerifier,
        readyTimeout: 10_000,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 3,
        algorithms: {
          // Public-key signature negotiation is handled by ssh2 using server-sig-algs.
          serverHostKey: { prepend: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256'], append: [], remove: [] },
        },
      });
    });
    return client;
  } catch (error) {
    client.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function createSshTunnel(client: SshClient): Promise<{ server: net.Server; sockets: Set<net.Socket>; port: number }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    try {
      client.forwardOut(socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, config.pg.host, config.pg.port, (error, stream) => {
        if (error || socket.destroyed) {
          stream?.destroy();
          socket.destroy();
          return;
        }
        stream.on('error', () => socket.destroy());
        stream.once('close', () => socket.destroy());
        socket.once('close', () => stream.destroy());
        socket.pipe(stream).pipe(socket);
      });
    } catch {
      socket.destroy();
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, sockets, port: (server.address() as net.AddressInfo).port });
    });
  });
}

export async function checkWpcDatabaseAuth(client: SshClient): Promise<void> {
  const { server, sockets, port } = await createSshTunnel(client);
  const pool = createCandidatePool(port);
  pool.on('error', () => {});
  const stop = () => {
    if (server.listening) server.close();
    for (const socket of sockets) socket.destroy();
  };
  client.once('close', stop);
  try {
    await pool.query('SELECT 1');
  } finally {
    client.removeListener('close', stop);
    stop();
    await pool.end();
  }
}

function createCandidatePool(port?: number): pg.Pool {
  return new Pool({
    ...(port === undefined && config.pg.connectionString ? { connectionString: config.pg.connectionString } : {
      host: port === undefined ? config.pg.host : '127.0.0.1',
      port: port ?? config.pg.port,
      database: config.pg.database,
      user: config.pg.user,
      password: config.pg.password,
    }),
    max: 12,
    connectionTimeoutMillis: 6_000,
    statement_timeout: 60_000,
  });
}

async function openCandidate(forceSsh = false): Promise<Candidate> {
  if (config.dbMode === 'direct_pg' && !forceSsh) {
    const pool = createCandidatePool();
    pool.on('error', () => {});
    const candidate: Candidate = {
      pool, sockets: new Set(), closed: false,
      status: {
        activeMode: 'remote_direct_pg', configuredMode: config.dbMode,
        remoteTarget: config.pg.host + ':' + config.pg.port + '/' + config.pg.database, connected: true,
      },
    };
    try {
      await pool.query('SELECT 1');
      return candidate;
    } catch (error) {
      await pool.end().catch(() => {});
      throw error;
    }
  }

  const client = await openWpcSshConnection();
  let candidate: Candidate | undefined;
  let disconnected = false;
  client.once('close', () => {
    disconnected = true;
    if (candidate) handleTunnelClose(candidate);
  });
  try {
    const { server, sockets, port } = await createSshTunnel(client);
    const pool = createCandidatePool(port);
    pool.on('error', () => {});
    candidate = {
      pool, client, server, sockets, closed: false,
      status: {
        activeMode: 'remote_ssh_pg', configuredMode: config.dbMode,
        remoteTarget: config.ssh.host + ' (SSH 隧道) -> ' + config.pg.database, connected: true,
      },
    };
    if (disconnected) throw new Error('SSH 隧道已断开');
    await pool.query('SELECT 1');
    return candidate;
  } catch (error) {
    if (candidate) closeCandidate(candidate);
    else client.end();
    throw error;
  }
}

function closeCandidate(candidate: Candidate): void {
  if (candidate.closed) return;
  candidate.closed = true;
  if (candidate.server?.listening) candidate.server.close();
  for (const socket of candidate.sockets) socket.destroy();
  candidate.client?.end();
  void candidate.pool.end().catch(() => {});
}

async function ensureLocalPglite(): Promise<PGlite> {
  if (!pgliteInstance) {
    if (!localOpening) {
      const instance = new PGlite(config.paths.pgliteDir);
      localOpening = instance.waitReady.then(() => {
        pgliteInstance = instance;
        return instance;
      }).catch((error) => {
        localOpening = undefined;
        throw error;
      });
    }
    await localOpening;
  }
  return pgliteInstance!;
}

async function activateFallback(reason?: string): Promise<void> {
  await ensureLocalPglite();
  currentStatus = {
    activeMode: reason ? 'local_pglite_fallback' : 'local_pglite',
    configuredMode: config.dbMode,
    remoteTarget: config.ssh.host + ' -> ' + config.pg.database,
    connected: true,
    fallbackReason: reason,
  };
}

function activate(candidate: Candidate): void {
  const previous = activeCandidate;
  activeCandidate = candidate;
  currentStatus = { ...candidate.status };
  if (previous && previous !== candidate) closeCandidate(previous);
}

function handleTunnelClose(candidate: Candidate): void {
  closeCandidate(candidate);
  if (activeCandidate !== candidate) return;
  activeCandidate = null;
  const reason = 'SSH 隧道意外断开';
  currentStatus = { ...candidate.status, connected: false, fallbackReason: reason };
  const recovering = (async () => {
    await activateFallback(reason);
    try {
      await prepareFallback?.(queryLocalPglite);
    } catch (error) {
      currentStatus = { ...currentStatus, connected: false };
      throw error;
    }
  })();
  openingFallback = recovering;
  void recovering.then(async () => {
    openingFallback = undefined;
    await afterFallback?.();
  }).catch(() => {
    openingFallback = undefined;
    console.error('SSH 隧道断开后的暂存库恢复失败');
  });
}

export async function initDatabaseConnection(options: Pick<ReconnectOptions, 'prepare' | 'afterConnect'> = {}): Promise<DbStatus> {
  if (config.dbMode === 'local_pg') {
    await activateFallback();
    return getDbStatus();
  }
  try {
    return await reconnectRemoteDatabase(options);
  } catch (error) {
    if (config.dbMode !== 'auto' || activeCandidate) throw error;
    const reason = safeDatabaseError(error);
    console.warn('wpc 数据库暂不可用，已启用本地暂存库:', reason);
    await activateFallback(reason);
    return getDbStatus();
  }
}

export async function reconnectRemoteDatabase(options: ReconnectOptions = {}): Promise<DbStatus> {
  if (changingDatabase) throw new Error('数据库连接或初始化正在进行');
  changingDatabase = true;
  let candidate: Candidate | undefined;
  let releaseBarrier: (() => void) | undefined;
  try {
    if (openingFallback) await openingFallback.catch(() => {});
    await options.beforeConnect?.();
    candidate = await openCandidate(options.forceSsh);
    if (options.prepare) {
      // Stop new application queries and drain old ones before reading the local source.
      migrationBarrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
      if (queriesInFlight) await new Promise<void>((resolve) => { drainQueries = resolve; });
      const client = await candidate.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '10s'");
        await options.prepare(async <T = any>(sql: string, params: any[] = []) => {
          const result = await client.query(sql, params);
          return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
        });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    }
    if (candidate.closed) throw new Error('SSH 隧道已断开，未切换数据库');
    activate(candidate);
    candidate = undefined;
    releaseBarrier?.();
    releaseBarrier = undefined;
    migrationBarrier = undefined;
    await options.afterConnect?.();
    return getDbStatus();
  } finally {
    if (candidate) closeCandidate(candidate);
    releaseBarrier?.();
    releaseBarrier = undefined;
    migrationBarrier = undefined;
    changingDatabase = false;
  }
}

export function startAutoReconnectWatcher(
  onReconnected?: () => Promise<void>,
  prepare?: ReconnectOptions['prepare'],
  onLocalFallback?: (query: DatabaseQuery) => Promise<void>,
  onFallbackReady?: () => Promise<void>,
): void {
  prepareFallback = onLocalFallback;
  afterFallback = onFallbackReady;
  if (config.dbMode !== 'auto' || reconnectTimer) return;
  reconnectTimer = setInterval(() => {
    if (changingDatabase || openingFallback || currentStatus.activeMode !== 'local_pglite_fallback') return;
    void reconnectRemoteDatabase({ forceSsh: true, prepare, afterConnect: onReconnected }).then((status) => {
      if (status.connected && status.activeMode === 'remote_ssh_pg') console.log('已自动恢复 wpc 远程数据库连接');
    }).catch(() => {});
  }, 45_000);
  reconnectTimer.unref();
}

export function getDbStatus(): DbStatus {
  return { ...currentStatus };
}

export function safeDatabaseError(error: unknown): string {
  let reason = error instanceof Error ? error.message : '数据库操作失败';
  for (const secret of [config.pg.password, config.pg.connectionString]) {
    if (secret) reason = reason.split(secret).join('[已脱敏]');
  }
  return /-----BEGIN|cannot parse privatekey/i.test(reason) ? 'SSH 私钥格式无效' : reason;
}

async function queryPglite<T>(sql: string, params: any[]): Promise<QueryResult<T>> {
  const local = await ensureLocalPglite();
  const result = await local.query<T>(sql, params);
  return { rows: result.rows, rowCount: result.rows.length || (result.affectedRows ?? 0) };
}

export async function queryLocalPglite<T = any>(sql: string, params: any[] = []): Promise<QueryResult<T>> {
  return queryPglite<T>(sql, params);
}

export async function dbQuery<T = any>(sql: string, params: any[] = []): Promise<QueryResult<T>> {
  while (migrationBarrier || openingFallback) await (migrationBarrier ?? openingFallback);
  queriesInFlight += 1;
  try {
    const candidate = activeCandidate;
    if (candidate) {
      const result = await candidate.pool.query(sql, params);
      return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
    }
    if (!currentStatus.connected) throw new Error('数据库连接尚未就绪');
    return await queryPglite<T>(sql, params);
  } finally {
    queriesInFlight -= 1;
    if (queriesInFlight === 0 && drainQueries) {
      drainQueries();
      drainQueries = undefined;
    }
  }
}

export async function withDatabaseTransaction<T>(
  work: (query: DatabaseQuery, mode: DbStatus['activeMode']) => Promise<T>,
  readOnly = false,
): Promise<T> {
  while (migrationBarrier || openingFallback) await (migrationBarrier ?? openingFallback);
  queriesInFlight += 1;
  try {
    const candidate = activeCandidate;
    const mode = currentStatus.activeMode;
    if (candidate) {
      const client = await candidate.pool.connect();
      try {
        await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
        const result = await work(async <R = any>(sql: string, params: any[] = []) => {
          const response = await client.query(sql, params);
          return { rows: response.rows as R[], rowCount: response.rowCount ?? response.rows.length };
        }, mode);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    }
    if (!currentStatus.connected) throw new Error('数据库连接尚未就绪');
    const local = await ensureLocalPglite();
    return await local.transaction(async (transaction) => {
      if (readOnly) await transaction.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return work(async <R = any>(sql: string, params: any[] = []) => {
        const response = await transaction.query<R>(sql, params);
        return { rows: response.rows, rowCount: response.rows.length || (response.affectedRows ?? 0) };
      }, mode);
    });
  } finally {
    queriesInFlight -= 1;
    if (queriesInFlight === 0 && drainQueries) {
      drainQueries();
      drainQueries = undefined;
    }
  }
}

export async function closeDatabaseConnection(): Promise<void> {
  if (reconnectTimer) clearInterval(reconnectTimer);
  reconnectTimer = undefined;
  const candidate = activeCandidate;
  activeCandidate = null;
  if (candidate) closeCandidate(candidate);
  if (pgliteInstance) await pgliteInstance.close();
  pgliteInstance = null;
  localOpening = undefined;
  currentStatus = { ...currentStatus, connected: false };
}
