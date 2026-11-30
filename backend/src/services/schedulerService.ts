import cron, { type ScheduledTask } from 'node-cron';
import { dbQuery, getDbStatus } from '../db/database.js';
import { config } from '../config.js';
import { searchCompassRankProducts } from '../collector/compassCollector.js';
import { registerProductsBatch } from './registrationService.js';
import { createAlert } from './alertService.js';

export interface MonitorTaskRecord {
  id: number;
  task_name: string;
  brand_keyword: string;
  category_path: string;
  rank_type: string;
  time_range: string;
  top_n: number;
  cron_expr: string;
  is_enabled: boolean;
  last_run_at: string | null;
  created_by: string;
  created_at: string;
}

const activeCronJobs = new Map<number, ScheduledTask>();
const runningTaskIds = new Set<number>();

export async function executeMonitorTaskById(
  taskId: number,
  modeOverride?: 'live' | 'demo'
): Promise<{
  status: string;
  fetchedCount: number;
  insertedCount: number;
  reviewCount: number;
  skippedCount: number;
  errorMsg?: string;
}> {
  if (runningTaskIds.has(taskId)) {
    throw new Error('该采集任务正在运行中，请勿重复触发');
  }

  const res = await dbQuery<MonitorTaskRecord>('SELECT * FROM monitor_tasks WHERE id = $1', [
    taskId,
  ]);
  if (res.rowCount === 0) {
    throw new Error('定时任务不存在');
  }
  const task = res.rows[0];
  runningTaskIds.add(taskId);
  const startedAt = Date.now();

  try {
    const searchRes = await searchCompassRankProducts({
      brandKeyword: task.brand_keyword,
      categoryPath: task.category_path,
      rankType: task.rank_type,
      timeRange: task.time_range,
      maxItems: task.top_n,
      mode: modeOverride || 'live',
    });

    const sliced = searchRes.items.slice(0, task.top_n);
    const regSummary = await registerProductsBatch({
      items: sliced,
      brandKeyword: task.brand_keyword,
      categoryPath: task.category_path,
      rankType: task.rank_type,
      timeRange: task.time_range,
      sourceMode: searchRes.sourceMode,
      operatorName: `定时任务:${task.task_name}`,
    });

    const durationMs = Date.now() - startedAt;
    await dbQuery('UPDATE monitor_tasks SET last_run_at = NOW() WHERE id = $1', [task.id]);
    await dbQuery(
      `INSERT INTO task_logs (task_id, task_name, status, fetched_count, inserted_count, review_count, skipped_count, duration_ms, error_msg)
       VALUES ($1, $2, 'success', $3, $4, $5, $6, $7, '')`,
      [
        task.id,
        task.task_name,
        sliced.length,
        regSummary.insertedCount,
        regSummary.reviewQueueCount,
        regSummary.skippedDuplicateCount,
        durationMs,
      ]
    );

    return {
      status: 'success',
      fetchedCount: sliced.length,
      insertedCount: regSummary.insertedCount,
      reviewCount: regSummary.reviewQueueCount,
      skippedCount: regSummary.skippedDuplicateCount,
    };
  } catch (err: any) {
    const errorMsg = err?.message || String(err);
    const durationMs = Date.now() - startedAt;

    await dbQuery(
      `INSERT INTO task_logs (task_id, task_name, status, fetched_count, inserted_count, review_count, skipped_count, duration_ms, error_msg)
       VALUES ($1, $2, 'failed', 0, 0, 0, 0, $3, $4)`,
      [task.id, task.task_name, durationMs, errorMsg]
    );

    await createAlert(
      'task_error',
      'error',
      `定时采集任务「${task.task_name}」执行异常`,
      errorMsg
    );

    return {
      status: 'failed',
      fetchedCount: 0,
      insertedCount: 0,
      reviewCount: 0,
      skippedCount: 0,
      errorMsg,
    };
  } finally {
    runningTaskIds.delete(taskId);
  }
}

export async function reloadSchedulerJobs(): Promise<void> {
  stopSchedulerJobs();
  if (config.desktop && !config.desktopRemoteScheduler && getDbStatus().activeMode.startsWith('remote_')) return;

  const res = await dbQuery<MonitorTaskRecord>(
    'SELECT * FROM monitor_tasks WHERE is_enabled = TRUE ORDER BY id ASC'
  );

  for (const task of res.rows) {
    if (!cron.validate(task.cron_expr)) {
      console.warn(`跳过无效 Cron 表达式任务 #${task.id}: ${task.cron_expr}`);
      continue;
    }
    const job = cron.schedule(task.cron_expr, () => {
      executeMonitorTaskById(task.id).catch((e) => {
        console.error(`定时任务 #${task.id} 执行失败:`, e);
      });
    });
    activeCronJobs.set(task.id, job);
  }
}

export function stopSchedulerJobs(): void {
  for (const job of activeCronJobs.values()) job.stop();
  activeCronJobs.clear();
}
