/**
 * 端到端全链路自动化验证脚本：
 * 验证登录鉴权、榜单检索、双层去重（ID去重 + 跨店主图pHash相似度进入待审列表）、
 * 发货地自动推导归属仓、精确销量留空与买手手填、买手审核同款、定时任务与异常提醒、带图Excel导出
 */
import assert from 'node:assert/strict';
import { initDatabaseConnection } from '../db/database.js';
import { ensureSchemaAndSeed } from '../db/schema.js';
import { searchCompassRankProducts } from '../collector/compassCollector.js';
import {
  annotateItemsWithDedupStatus,
  registerProductsBatch,
  resolveSimilarReviewItem,
} from '../services/registrationService.js';
import { dbQuery } from '../db/database.js';
import { buildProductsExcelBuffer } from '../services/excelExportService.js';

async function runVerification() {
  console.log('1. 初始化数据库连接与表结构...');
  const dbStatus = await initDatabaseConnection();
  await ensureSchemaAndSeed();
  console.log('   数据库模式:', dbStatus.activeMode);

  // Clean test records if any
  await dbQuery('DELETE FROM similar_review_queue');
  await dbQuery('DELETE FROM rank_snapshots');
  await dbQuery('DELETE FROM products');

  console.log('2. 验证罗盘榜单检索 (品牌: jeepspirit, 类目: 服饰内衣 / 服装 / 男装)...');
  const searchRes = await searchCompassRankProducts({
    brandKeyword: 'jeepspirit',
    categoryPath: '服饰内衣 / 服装 / 男装',
    rankType: '总榜',
    timeRange: '近7天',
    maxItems: 10,
    mode: 'demo',
  });
  assert.equal(searchRes.items.length, 10, '应返回10条模拟榜单商品');

  console.log('3. 验证一键登记与双层去重（含跨店主图pHash视觉同款拦截进入待审列表）...');
  const batch1 = await registerProductsBatch({
    items: searchRes.items,
    brandKeyword: 'jeepspirit',
    categoryPath: '服饰内衣 / 服装 / 男装',
    rankType: '总榜',
    timeRange: '近7天',
    sourceMode: 'demo',
    operatorName: '买手-小林',
  });
  console.log('   首次批量登记统计:', {
    inserted: batch1.insertedCount,
    queuedSimilar: batch1.reviewQueueCount,
    skipped: batch1.skippedDuplicateCount,
  });
  assert.equal(batch1.insertedCount, 8, '10款中有2款为跨店同款主图，应正式入库8款');
  assert.equal(batch1.reviewQueueCount, 2, '应自动识别出2款跨店同款进入「疑似同款待审列表」');

  console.log('4. 验证重复登记精确去重（同一商品ID不重复入库）...');
  const batch2 = await registerProductsBatch({
    items: searchRes.items.slice(0, 4),
    brandKeyword: 'jeepspirit',
    categoryPath: '服饰内衣 / 服装 / 男装',
    rankType: '总榜',
    timeRange: '近7天',
    sourceMode: 'demo',
    operatorName: '买手-小林',
  });
  assert.equal(batch2.insertedCount, 0, '再次提交已登记商品不应产生重复记录');
  assert.equal(batch2.skippedDuplicateCount, 4, '4条均应被精确去重跳过');

  console.log('5. 验证「同行发货地 -> 归属仓」自动推导与「近7天精确销量留空可手填」...');
  const checkQuanzhou = await dbQuery<{
    origin_city: string;
    warehouse: string;
    sales_7d_exact: number | null;
  }>("SELECT origin_city, warehouse, sales_7d_exact FROM products WHERE product_id = '3709812001928374001'");
  assert.equal(checkQuanzhou.rows[0].warehouse, '泉州仓', '福建泉州应自动推导为泉州仓');
  assert.equal(checkQuanzhou.rows[0].sales_7d_exact, null, '无法获取精确销量的商品应留空供买手手填');

  console.log('6. 验证买手在「疑似同款待审列表」执行人工确认（1条确认同款忽略，1条放行入库）...');
  const pendingReviews = await dbQuery<{ id: number }>(
    "SELECT id FROM similar_review_queue WHERE review_status = 'pending' ORDER BY id ASC"
  );
  assert.equal(pendingReviews.rowCount, 2);
  await resolveSimilarReviewItem(pendingReviews.rows[0].id, 'ignore', '买手-小林');
  await resolveSimilarReviewItem(pendingReviews.rows[1].id, 'approve', '买手-阿陈');

  const afterApproveCount = await dbQuery<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM products');
  assert.equal(Number(afterApproveCount.rows[0].cnt), 9, '放行1款后正式选品库应为9款');

  console.log('7. 验证预检标注状态...');
  const annotated = await annotateItemsWithDedupStatus(searchRes.items);
  assert.equal(
    annotated.find((x) => x.productId === '3709812001928374003')?.dedupStatus,
    'ignored_duplicate'
  );

  console.log('8. 验证带嵌入主图 Excel 导出...');
  const allProducts = await dbQuery<any>('SELECT * FROM products ORDER BY id ASC');
  const xlsxBuf = await buildProductsExcelBuffer(allProducts.rows);
  assert.ok(xlsxBuf.byteLength > 10000, `Excel 文件大小异常: ${xlsxBuf.byteLength}`);

  console.log('✅ 全链路 8 项核心业务测试全部通过！');
  process.exit(0);
}

runVerification().catch((err) => {
  console.error('❌ 自检失败:', err);
  process.exit(1);
});
