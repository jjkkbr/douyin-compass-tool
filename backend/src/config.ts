import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktop = process.env.APP_DESKTOP_MODE === '1';
dotenv.config({ path: process.env.APP_ENV_FILE || path.resolve(__dirname, '../.env') });

const rootDataDir = path.resolve(process.env.APP_DATA_DIR || path.resolve(__dirname, '../../data'));
const imagesDir = path.join(rootDataDir, 'images');
const browserProfileDir = path.join(rootDataDir, 'browser-profile');
const pgliteDir = path.join(rootDataDir, 'pglite');
const backupRetention = Number(process.env.BACKUP_RETENTION_COUNT || 14);

for (const dir of [rootDataDir, imagesDir, browserProfileDir, pgliteDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const config = {
  desktop,
  desktopRemote: desktop && process.env.DESKTOP_ALLOW_REMOTE === '1',
  desktopRemoteScheduler: desktop && process.env.DESKTOP_REMOTE_SCHEDULER === '1',
  port: Number(process.env.PORT || 3100),
  host: process.env.HOST || '0.0.0.0',
  jwtSecret: process.env.JWT_SECRET || randomBytes(32).toString('hex'),
  dbMode: ((desktop && process.env.DESKTOP_ALLOW_REMOTE !== '1')
    ? 'local_pg' : process.env.DB_CONNECTION_MODE || (desktop ? 'local_pg' : 'auto')) as
    | 'auto'
    | 'ssh_pg'
    | 'direct_pg'
    | 'local_pg',
  pg: {
    host: process.env.PG_HOST || '127.0.0.1',
    port: Number(process.env.PG_PORT || 5432),
    database: process.env.PG_DATABASE || 'douyin_compass',
    user: process.env.PG_USER || 'compass_app',
    password: process.env.PG_PASSWORD || '',
    connectionString: process.env.DATABASE_URL,
  },
  ssh: {
    host: process.env.SSH_HOST || '',
    port: Number(process.env.SSH_PORT || 22),
    username: process.env.SSH_USER || 'root',
    privateKeyPath: process.env.SSH_PRIVATE_KEY_PATH || '',
    knownHostsPath: process.env.SSH_KNOWN_HOSTS_PATH || '',
  },
  browserChannel: process.env.BROWSER_CHANNEL || 'msedge',
  similarityThreshold: Number(process.env.SIMILARITY_THRESHOLD || 85),
  paths: {
    rootDataDir,
    imagesDir,
    browserProfileDir,
    pgliteDir,
  },
  backup: {
    enabled: process.env.BACKUP_ENABLED !== 'false',
    cronExpression: process.env.BACKUP_CRON || '30 3 * * *',
    retentionCount: Number.isFinite(backupRetention) ? Math.max(1, Math.floor(backupRetention)) : 14,
    localDir: path.resolve(rootDataDir, 'backups'),
    remoteDir: process.env.WPC_BACKUP_DIR || '/root/backups/douyin-compass-tool',
    uploadToWpc: process.env.BACKUP_UPLOAD_WPC !== 'false',
  },
};
