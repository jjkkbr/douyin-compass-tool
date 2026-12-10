import { config } from '../config.js';
import { dbQuery } from '../db/database.js';

export const MIN_SIMILARITY_THRESHOLD = 75;
export const MAX_SIMILARITY_THRESHOLD = 95;
const thresholdKey = 'similarity_threshold';

function isValidThreshold(value: number): boolean {
  return Number.isFinite(value) && value >= MIN_SIMILARITY_THRESHOLD && value <= MAX_SIMILARITY_THRESHOLD;
}

export async function getSimilarityThreshold(): Promise<number> {
  const result = await dbQuery<{ setting_value: string }>(
    'SELECT setting_value FROM app_settings WHERE setting_key = $1', [thresholdKey],
  );
  const stored = Number(result.rows[0]?.setting_value);
  if (isValidThreshold(stored)) return stored;

  const fallback = Number.isFinite(config.similarityThreshold) ? config.similarityThreshold : 85;
  return Math.min(MAX_SIMILARITY_THRESHOLD, Math.max(MIN_SIMILARITY_THRESHOLD, fallback));
}

export class InvalidSimilarityThresholdError extends Error {
  constructor() {
    super('相似度阈值必须是 75 到 95 之间的数字');
  }
}

export async function setSimilarityThreshold(value: unknown, updatedBy = ''): Promise<number> {
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if (!isValidThreshold(number)) throw new InvalidSimilarityThresholdError();
  const threshold = Math.round(number * 10) / 10;
  await dbQuery(
    `INSERT INTO app_settings (setting_key, setting_value, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value,
       updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [thresholdKey, String(threshold), updatedBy],
  );
  return threshold;
}
