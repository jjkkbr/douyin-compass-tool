import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import cron, { type ScheduledTask } from 'node-cron';
import type { SFTPWrapper, Stats, FileEntry } from 'ssh2';
import { config } from '../config.js';
import { openWpcSshConnection, withDatabaseTransaction } from '../db/database.js';
import { createAlert } from './alertService.js';

const execFileAsync = promisify(execFile);
const tables = [
  'team_users', 'products', 'rank_snapshots', 'similar_review_queue',
  'warehouse_rules', 'monitor_tasks', 'task_logs', 'system_alerts',
  'shop_origin_memory', 'app_settings',
] as const;
const archiveNamePattern = /^compass-backup-[\w-]+\.tar\.gz$/;

interface BackupFile {
  filename: string;
  size: number;
  modifiedAt: string;
}

interface BackupResult {
  trigger: 'manual' | 'scheduled';
  startedAt: string;
  finishedAt: string;
  file: BackupFile | null;
  remoteStatus: 'skipped' | 'uploaded' | 'failed';
  remoteMessage?: string;
  warning?: string;
  error?: string;
}

let inFlight: Promise<BackupResult> | undefined;
let lastRun: BackupResult | null = null;
let scheduledTask: ScheduledTask | undefined;

export class BackupInProgressError extends Error {}
export class InvalidBackupNameError extends Error {}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function isArchiveName(filename: string): boolean {
  return archiveNamePattern.test(filename) && !/[\r\n]/.test(filename);
}

export async function listLocalBackups(): Promise<BackupFile[]> {
  const dir = config.backup.localDir;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const files = await Promise.all(entries.filter((entry) => entry.isFile() && isArchiveName(entry.name))
    .map(async ({ name }) => {
      const stat = await fs.lstat(path.join(dir, name)).catch((error) => {
        if (isMissing(error)) return null;
        throw error;
      });
      if (!stat?.isFile()) return null;
      return { filename: name, size: stat.size, modifiedAt: stat.mtime.toISOString() };
    }));
  return files.filter((file): file is BackupFile => file !== null)
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || b.filename.localeCompare(a.filename));
}

export async function resolveSafeBackupFilePath(filename?: string): Promise<string | null> {
  const name = filename ?? (await listLocalBackups())[0]?.filename;
  if (name === undefined) return null;
  if (!isArchiveName(name)) throw new InvalidBackupNameError('备份文件名无效');
  const base = path.resolve(config.backup.localDir);
  const target = path.resolve(base, name);
  if (path.dirname(target) !== base) throw new InvalidBackupNameError('备份文件路径无效');
  try {
    if (!(await fs.lstat(target)).isFile()) return null;
    const realBase = await fs.realpath(base);
    const realTarget = await fs.realpath(target);
    return path.dirname(realTarget) === realBase ? realTarget : null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function exportSnapshot(filename: string): Promise<void> {
  const file = await fs.open(filename, 'wx', 0o600);
  try {
    await withDatabaseTransaction(async (query, dbMode) => {
      await file.writeFile(`{"metadata":${JSON.stringify({ exportedAt: new Date().toISOString(), dbMode, tables })},"tables":{`);
      for (const [index, table] of tables.entries()) {
        const { rows } = await query<{ data: string }>(`SELECT row_to_json(t)::text AS data FROM ${table} t ORDER BY id`);
        await file.writeFile(`${index === 0 ? '' : ','}${JSON.stringify(table)}:[${rows.map(({ data }) => data).join(',')}]`);
      }
      await file.writeFile('}}\n');
    }, true);
  } finally {
    await file.close();
  }
}

function sftpCall<T>(execute: (callback: (error: Error | null | undefined, value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => execute((error, value) => error ? reject(error) : resolve(value)));
}

async function ensureRemoteDir(sftp: SFTPWrapper, directory: string): Promise<void> {
  let current = '';
  for (const segment of directory.split('/').filter(Boolean)) {
    current += '/' + segment;
    const stat = () => sftpCall<Stats>((cb) => sftp.lstat(current, cb));
    const info = await stat().catch(async (error) => {
      if (error?.code !== 2) throw error;
      await sftpCall<void>((cb) => sftp.mkdir(current, { mode: 0o700 }, cb)).catch(async (mkdirError) => {
        if (!(await stat().catch(() => null))?.isDirectory()) throw mkdirError;
      });
      return stat();
    });
    if (!info.isDirectory()) throw new Error('远端备份目录无效');
  }
}

async function uploadToWpc(localFile: string, filename: string): Promise<void> {
  const directory = config.backup.remoteDir.replace(/\/+$/, '');
  if (!directory.startsWith('/') || directory.split('/').some((part) => part === '..' || part === '.')) {
    throw new Error('远端备份目录无效');
  }
  const client = await openWpcSshConnection();
  const timeout = setTimeout(() => client.destroy(), 5 * 60_000);
  try {
    const sftp = await sftpCall<SFTPWrapper>((cb) => client.sftp(cb));
    await ensureRemoteDir(sftp, directory);
    const destination = path.posix.join(directory, filename);
    const staging = `${destination}.${randomUUID()}.partial`;
    try {
      await sftpCall<void>((cb) => sftp.fastPut(localFile, staging, { mode: 0o600 }, cb));
      await sftpCall<void>((cb) => sftp.rename(staging, destination, cb));
    } catch (error) {
      await sftpCall<void>((cb) => sftp.unlink(staging, cb)).catch(() => {});
      throw error;
    }
    const entries = await sftpCall<FileEntry[]>((cb) => sftp.readdir(directory, cb));
    const older = entries.filter((entry) => (entry.attrs.mode & 0o170000) === 0o100000
      && entry.filename !== filename && isArchiveName(entry.filename))
      .sort((a, b) => b.attrs.mtime - a.attrs.mtime || b.filename.localeCompare(a.filename));
    for (const entry of older.slice(config.backup.retentionCount - 1)) {
      await sftpCall<void>((cb) => sftp.unlink(path.posix.join(directory, entry.filename), cb));
    }
  } finally {
    clearTimeout(timeout);
    client.end();
  }
}

async function buildArchive(result: BackupResult): Promise<BackupFile> {
  const dir = config.backup.localDir;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const working = await fs.mkdtemp(path.join(dir, '.compass-stage-'));
  try {
    const folder = path.join(working, 'snapshot');
    await fs.mkdir(folder, { mode: 0o700 });
    await exportSnapshot(path.join(folder, 'db-snapshot.json'));
    const imagesDir = config.paths.imagesDir;
    const images = await fs.lstat(imagesDir).catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (images?.isDirectory()) {
      await fs.cp(imagesDir, path.join(folder, 'images'), {
        recursive: true,
        filter: async (source) => {
          const stat = await fs.lstat(source);
          return stat.isFile() || stat.isDirectory();
        },
      });
    }
    const windowsTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const tar = process.platform === 'win32' && existsSync(windowsTar) ? windowsTar : 'tar';
    const temporary = path.join(working, 'archive.tar.gz');
    await fs.writeFile(temporary, '', { flag: 'wx', mode: 0o600 });
    await execFileAsync(tar, ['-czf', temporary, '-C', working, 'snapshot'], { windowsHide: true, timeout: 5 * 60_000 });
    const stat = await fs.stat(temporary);
    const timestamp = result.startedAt.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const basename = `compass-backup-${timestamp}`;
    const filename = existsSync(path.join(dir, `${basename}.tar.gz`))
      ? `${basename}-${randomUUID().slice(0, 8)}.tar.gz`
      : `${basename}.tar.gz`;
    await fs.rename(temporary, path.join(dir, filename));
    return { filename, size: stat.size, modifiedAt: stat.mtime.toISOString() };
  } finally {
    await fs.rm(working, { recursive: true, force: true }).catch(() => {
      result.warning = '备份临时文件清理失败';
    });
  }
}

async function performBackup(trigger: BackupResult['trigger']): Promise<BackupResult> {
  const result: BackupResult = {
    trigger, startedAt: new Date().toISOString(), finishedAt: '', file: null, remoteStatus: 'skipped',
  };
  try {
    result.file = await buildArchive(result);
    const { filename } = result.file;
    try {
      const older = (await listLocalBackups()).filter((file) => file.filename !== filename);
      for (const file of older.slice(config.backup.retentionCount - 1)) {
        await fs.unlink(path.join(config.backup.localDir, file.filename));
      }
    } catch {
      result.warning = '本地历史备份清理失败';
    }
    if (!config.backup.uploadToWpc) result.remoteMessage = '异地同步已关闭';
    else if (!config.ssh.host || !config.ssh.privateKeyPath || !config.ssh.knownHostsPath) {
      result.remoteMessage = '异地同步未配置 SSH 凭据或主机校验';
    } else {
      try {
        await uploadToWpc(path.join(config.backup.localDir, filename), filename);
        result.remoteStatus = 'uploaded';
      } catch {
        result.remoteStatus = 'failed';
        result.remoteMessage = 'wpc 异地同步失败，本地备份已保留';
        await createAlert('backup_remote_failed', 'warning', '备份异地同步失败',
          `${result.remoteMessage}（${filename}）`).catch(() => console.warn('无法写入备份告警'));
      }
    }
    return result;
  } catch {
    result.error = '生成本地备份失败，请检查数据目录、可用空间与 tar';
    throw new Error(result.error);
  } finally {
    result.finishedAt = new Date().toISOString();
    lastRun = result;
  }
}

export async function runBackupNow(trigger: BackupResult['trigger'] = 'manual'): Promise<BackupResult> {
  if (inFlight) throw new BackupInProgressError('已有备份正在运行');
  inFlight = performBackup(trigger);
  try {
    return await inFlight;
  } finally {
    inFlight = undefined;
  }
}

export function getBackupStatus() {
  return {
    running: Boolean(inFlight), lastRun,
    schedule: {
      enabled: config.backup.enabled,
      active: Boolean(scheduledTask),
      cronExpression: config.backup.cronExpression,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      retentionCount: config.backup.retentionCount,
      uploadToWpc: config.backup.uploadToWpc,
    },
  };
}

export function startBackupScheduler(): void {
  if (!config.backup.enabled || scheduledTask) return;
  if (!cron.validate(config.backup.cronExpression)) {
    console.warn('BACKUP_CRON 无效，自动备份未启动');
    return;
  }
  scheduledTask = cron.schedule(config.backup.cronExpression, () => {
    if (!inFlight) void runBackupNow('scheduled').catch(() => console.warn('计划备份失败'));
  });
}

export async function stopBackupScheduler(): Promise<void> {
  scheduledTask?.stop();
  scheduledTask = undefined;
  await inFlight?.catch(() => {});
}
