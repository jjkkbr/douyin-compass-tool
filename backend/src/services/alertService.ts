import { dbQuery } from '../db/database.js';

export interface SystemAlert {
  id: number;
  alert_type: string;
  severity: 'info' | 'warning' | 'error';
  title: string;
  detail: string;
  is_read: boolean;
  created_at: string;
}

export async function createAlert(
  alertType: string,
  severity: 'info' | 'warning' | 'error',
  title: string,
  detail: string
): Promise<void> {
  // Prevent duplicate unread alerts of same type & title
  const existing = await dbQuery<{ id: number }>(
    `SELECT id FROM system_alerts WHERE alert_type = $1 AND title = $2 AND is_read = FALSE LIMIT 1`,
    [alertType, title]
  );
  if (existing.rowCount > 0) {
    await dbQuery(
      `UPDATE system_alerts SET detail = $1, created_at = NOW() WHERE id = $2`,
      [detail, existing.rows[0].id]
    );
    return;
  }

  await dbQuery(
    `INSERT INTO system_alerts (alert_type, severity, title, detail) VALUES ($1, $2, $3, $4)`,
    [alertType, severity, title, detail]
  );
}

export async function listAlerts(unreadOnly = false): Promise<SystemAlert[]> {
  const sql = unreadOnly
    ? `SELECT * FROM system_alerts WHERE is_read = FALSE ORDER BY created_at DESC LIMIT 50`
    : `SELECT * FROM system_alerts ORDER BY is_read ASC, created_at DESC LIMIT 100`;
  const res = await dbQuery<SystemAlert>(sql);
  return res.rows;
}

export async function markAlertRead(id: number): Promise<void> {
  await dbQuery(`UPDATE system_alerts SET is_read = TRUE WHERE id = $1`, [id]);
}

export async function markAllAlertsRead(): Promise<void> {
  await dbQuery(`UPDATE system_alerts SET is_read = TRUE WHERE is_read = FALSE`);
}
