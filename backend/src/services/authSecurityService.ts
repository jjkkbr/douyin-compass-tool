import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';

const MAX_FAILURES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const MAX_TRACKED_KEYS = 20_000;

interface FailureRecord {
  count: number;
  expiresAt: number;
  lockedUntil: number;
}

interface IpRequest {
  socket: { remoteAddress?: string };
  headers: Record<string, string | string[] | undefined>;
}

const loginFailures = new Map<string, FailureRecord>();

function firstValidIp(value: string | string[] | undefined): string | undefined {
  const candidate = (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim();
  if (!candidate) return undefined;
  const unbracketed = candidate.startsWith('[') && candidate.includes(']')
    ? candidate.slice(1, candidate.indexOf(']'))
    : candidate;
  return isIP(unbracketed) ? unbracketed : undefined;
}

export function extractClientIp(req: IpRequest): string {
  const remoteAddress = req.socket.remoteAddress || 'unknown';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress)) return remoteAddress;
  return firstValidIp(req.headers['x-forwarded-for'])
    || firstValidIp(req.headers['x-real-ip'])
    || remoteAddress;
}

function failureKey(ip: string, username: string): string {
  return `${ip}\u0000${username.trim().toLowerCase()}`;
}

export function getLoginLockout(ip: string, username: string): { locked: boolean; remainingSeconds: number } {
  const key = failureKey(ip, username);
  const record = loginFailures.get(key);
  if (!record) return { locked: false, remainingSeconds: 0 };
  const remainingMs = record.lockedUntil - Date.now();
  if (record.expiresAt <= Date.now()) loginFailures.delete(key);
  return { locked: remainingMs > 0, remainingSeconds: Math.max(0, Math.ceil(remainingMs / 1000)) };
}

export function recordLoginFailure(ip: string, username: string): void {
  const now = Date.now();
  const key = failureKey(ip, username);
  const existing = loginFailures.get(key);
  if (existing && existing.lockedUntil > now) return;
  const count = (existing && existing.expiresAt > now ? existing.count : 0) + 1;
  loginFailures.delete(key);
  loginFailures.set(key, { count, expiresAt: now + LOCKOUT_MS, lockedUntil: count >= MAX_FAILURES ? now + LOCKOUT_MS : 0 });
  if (loginFailures.size > MAX_TRACKED_KEYS) {
    const oldest = loginFailures.keys().next().value;
    if (oldest !== undefined) loginFailures.delete(oldest);
  }
}

export function clearLoginFailures(username?: string, ip?: string): void {
  if (!username) {
    loginFailures.clear();
    return;
  }
  const normalizedUsername = username.trim().toLowerCase();
  if (ip) {
    loginFailures.delete(failureKey(ip, normalizedUsername));
    return;
  }
  for (const key of loginFailures.keys()) {
    if (key.slice(key.indexOf('\u0000') + 1) === normalizedUsername) loginFailures.delete(key);
  }
}

export function resetRateLimiterForTest(): void {
  loginFailures.clear();
}

export function validatePasswordStrength(password: unknown): string | null {
  if (typeof password !== 'string') return '密码必须为字符串';
  const length = [...password].length;
  if (length < 8) return '密码长度不能少于 8 位';
  if (length > 128) return '密码长度不能超过 128 位';
  return null;
}

const HASH_PREFIX = 'bcrypt-sha256:';
const DUMMY_HASH = bcrypt.hashSync('unused-login-placeholder', 10);

function passwordDigest(password: string): string {
  return createHash('sha256').update(password).digest('base64');
}

export async function hashPassword(password: string): Promise<string> {
  // bcrypt only uses the first 72 bytes. Hash the full password before bcrypt.
  return HASH_PREFIX + await bcrypt.hash(passwordDigest(password), 10);
}

export async function verifyPassword(password: unknown, storedHash?: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length > 256) return false;
  const hash = storedHash ?? DUMMY_HASH;
  const matches = hash.startsWith(HASH_PREFIX)
    ? await bcrypt.compare(passwordDigest(password), hash.slice(HASH_PREFIX.length))
    : await bcrypt.compare(password, hash);
  return Boolean(storedHash) && matches;
}
