import { closeDatabaseConnection, safeDatabaseError } from '../db/database.js';
import { provisionAndSyncWpcDatabase, reconnectAndSyncWpcDatabase } from '../db/wpcProvisionService.js';

try {
  const result = process.argv.includes('--provision')
    ? await provisionAndSyncWpcDatabase()
    : await reconnectAndSyncWpcDatabase();
  console.log('wpc 数据库同步完成:', result.migratedCounts);
} catch (error) {
  console.error('wpc 数据库同步失败:', safeDatabaseError(error));
  process.exitCode = 1;
} finally {
  await closeDatabaseConnection();
}
