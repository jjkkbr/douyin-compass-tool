import { dbQuery, withDatabaseTransaction, type DatabaseQuery } from '../db/database.js';
import {
  enrichProductDetailFromStorePage,
  type CompassRankItem,
} from '../collector/compassCollector.js';
import {
  computeVisualSimilarity,
  downloadAndSignImage,
} from './imageDedupService.js';
import { mapOriginToWarehouse } from './warehouseService.js';
import { lookupShopOrigin, rememberShopOrigin } from './shopOriginService.js';
import { getSimilarityThreshold } from './settingsService.js';

export interface AnnotatedCompassItem extends CompassRankItem {
  dedupStatus: 'new' | 'registered' | 'pending_review' | 'ignored_duplicate';
  matchedProductId?: string;
  similarityScore?: number;
}

export interface BatchRegisterInput {
  items: CompassRankItem[];
  brandKeyword: string;
  categoryPath: string;
  rankType: string;
  timeRange: string;
  sourceMode?: 'live' | 'demo';
  operatorName: string;
  forceInsertAll?: boolean;
}

export interface BatchRegisterSummary {
  totalSubmitted: number;
  insertedCount: number;
  reviewQueueCount: number;
  skippedDuplicateCount: number;
  details: Array<{
    productId: string;
    title: string;
    outcome: 'inserted' | 'queued_similar' | 'skipped_existing';
    matchedProductId?: string;
    similarityScore?: number;
  }>;
}

/**
 * 搜索结果返回前端前，预标注库内去重状态（已入库 / 待审同款 / 已忽略同款）
 */
export async function annotateItemsWithDedupStatus(
  items: CompassRankItem[]
): Promise<AnnotatedCompassItem[]> {
  if (items.length === 0) return [];

  const existingProducts = await dbQuery<{
    product_id: string;
    title: string;
    shop_name: string;
  }>('SELECT product_id, title, shop_name FROM products');
  const registeredSet = new Set(existingProducts.rows.map((r) => r.product_id));

  const reviewRows = await dbQuery<{
    candidate_product_id: string;
    matched_product_id: string;
    similarity_score: string;
    review_status: string;
  }>('SELECT candidate_product_id, matched_product_id, similarity_score::text, review_status FROM similar_review_queue');

  const reviewMap = new Map(reviewRows.rows.map((r) => [r.candidate_product_id, r]));

  return items.map((item) => {
    if (registeredSet.has(item.productId)) {
      return {
        ...item,
        dedupStatus: 'registered',
        matchedProductId: item.productId,
        similarityScore: 100,
      };
    }
    const rev = reviewMap.get(item.productId);
    if (rev) {
      return {
        ...item,
        dedupStatus: rev.review_status === 'pending' ? 'pending_review' : 'ignored_duplicate',
        matchedProductId: rev.matched_product_id,
        similarityScore: Number(rev.similarity_score),
      };
    }
    return {
      ...item,
      dedupStatus: 'new',
    };
  });
}

async function upsertRankSnapshot(
  productId: string,
  rankType: string,
  timeRange: string,
  item: CompassRankItem
): Promise<void> {
  await dbQuery(
    `INSERT INTO rank_snapshots (product_id, snapshot_date, rank_type, time_range, rank_position, sales_range_text, gmv_range_text)
     VALUES ($1, CURRENT_DATE, $2, $3, $4, $5, $6)
     ON CONFLICT (product_id, snapshot_date, rank_type)
     DO UPDATE SET
       rank_position = EXCLUDED.rank_position,
       sales_range_text = EXCLUDED.sales_range_text,
       gmv_range_text = EXCLUDED.gmv_range_text`,
    [
      productId,
      rankType || '总榜',
      timeRange || '近7天',
      item.rankPosition || 0,
      item.salesRangeText || '',
      item.gmvRangeText || '',
    ]
  );
}

/**
 * 一键登记 / 定时自动入库核心流水线：
 * 1) 商品 ID 精确去重（已登记过的不重复入库，仅记录当日上榜快照）
 * 2) 二次补全同行发货地与精确销量（若无则留空供买手手填）
 * 3) 下载商品主图并计算 2D-DCT pHash + 颜色直方图
 * 4) 跨店主图相似度比对 -> 超过阈值进入「疑似同款待审列表」由买手确认
 * 5) 根据「同行发货地 -> 归属仓」规则自动推导归属仓并写入正式库
 */
export async function registerProductsBatch(
  input: BatchRegisterInput
): Promise<BatchRegisterSummary> {
  const summary: BatchRegisterSummary = {
    totalSubmitted: input.items.length,
    insertedCount: 0,
    reviewQueueCount: 0,
    skippedDuplicateCount: 0,
    details: [],
  };

  // Load existing product hashes (including items inserted earlier in the same batch!)
  const existingRows = await dbQuery<{
    product_id: string;
    image_phash: string;
    image_color_sig: string;
  }>('SELECT product_id, image_phash, image_color_sig FROM products');

  const knownProducts = [...existingRows.rows];
  const knownProductIds = new Set(knownProducts.map((p) => p.product_id));

  const reviewRows = await dbQuery<{
    candidate_product_id: string;
    review_status: string;
  }>('SELECT candidate_product_id, review_status FROM similar_review_queue');
  const knownReviewIds = new Set(reviewRows.rows.map((r) => r.candidate_product_id));
  const similarityThreshold = await getSimilarityThreshold();

  for (const item of input.items) {
    // 1. 第一层：商品 ID 精确去重
    if (knownProductIds.has(item.productId) || knownReviewIds.has(item.productId)) {
      if (knownProductIds.has(item.productId)) {
        await upsertRankSnapshot(item.productId, input.rankType, input.timeRange, item);
      }
      summary.skippedDuplicateCount++;
      summary.details.push({
        productId: item.productId,
        title: item.title,
        outcome: 'skipped_existing',
      });
      continue;
    }

    // 2. 二次补全详情（同行发货地 + 近7天精确销量）
    const enriched = await enrichProductDetailFromStorePage(
      item,
      input.sourceMode || 'live'
    );
    const capturedOrigin = enriched.originCity.trim() || (item.originCity || '').trim();
    const shopName = item.shopName || '';
    if (capturedOrigin) await rememberShopOrigin(shopName, capturedOrigin, 'collector', input.operatorName);
    const originCity = capturedOrigin || await lookupShopOrigin(shopName);
    const sales7dExact = enriched.sales7dExact ?? item.sales7dExact ?? null;
    const warehouse = await mapOriginToWarehouse(originCity);

    // 3. 下载主图并生成感知哈希与颜色签名
    const imgSig = await downloadAndSignImage(
      item.productId,
      item.imageUrl,
      item.title.slice(0, 12),
      item.demoColorHex || '#334155'
    );

    // 4. 第二层：跨店主图视觉同款检测
    let bestMatchId = '';
    let bestScore = 0;

    if (!input.forceInsertAll && imgSig.phash) {
      for (const existing of knownProducts) {
        if (!existing.image_phash) continue;
        const score = computeVisualSimilarity(
          imgSig.phash,
          imgSig.colorSig,
          existing.image_phash,
          existing.image_color_sig
        );
        if (score > bestScore) {
          bestScore = score;
          bestMatchId = existing.product_id;
        }
      }
    }

    if (!input.forceInsertAll && bestScore >= similarityThreshold && bestMatchId) {
      const candidatePayload = {
        productId: item.productId,
        brandKeyword: input.brandKeyword,
        categoryPath: input.categoryPath,
        rankType: input.rankType,
        timeRange: input.timeRange,
        rankPosition: item.rankPosition,
        title: item.title,
        imageUrl: item.imageUrl,
        imageLocalPath: imgSig.localRelativePath,
        imagePhash: imgSig.phash,
        imageColorSig: imgSig.colorSig,
        productUrl: item.productUrl,
        shopName: item.shopName,
        priceText: item.priceText,
        sales7dExact,
        salesRangeText: item.salesRangeText,
        gmvRangeText: item.gmvRangeText,
        originCity,
        warehouse,
        createdBy: input.operatorName,
      };

      await dbQuery(
        `INSERT INTO similar_review_queue (candidate_product_id, matched_product_id, similarity_score, candidate_payload, review_status)
         VALUES ($1, $2, $3, $4::jsonb, 'pending')
         ON CONFLICT (candidate_product_id) DO NOTHING`,
        [item.productId, bestMatchId, bestScore, JSON.stringify(candidatePayload)]
      );

      knownReviewIds.add(item.productId);
      summary.reviewQueueCount++;
      summary.details.push({
        productId: item.productId,
        title: item.title,
        outcome: 'queued_similar',
        matchedProductId: bestMatchId,
        similarityScore: bestScore,
      });
      continue;
    }

    // 5. 正式写入选品库
    await dbQuery(
      `INSERT INTO products (
        product_id, register_date, brand_keyword, category_path, rank_type,
        title, image_url, image_local_path, image_phash, image_color_sig,
        product_url, shop_name, price_text, sales_7d_exact, sales_range_text,
        gmv_range_text, origin_city, warehouse, buyer_name, status, created_by
      ) VALUES (
        $1, CURRENT_DATE, $2, $3, $4,
        $5, $6, $7, $8, $9,
        $10, $11, $12, $13, $14,
        $15, $16, $17, $18, '待挑选', $19
      ) ON CONFLICT (product_id) DO NOTHING`,
      [
        item.productId,
        input.brandKeyword || '',
        input.categoryPath || '',
        input.rankType || '总榜',
        item.title,
        item.imageUrl || '',
        imgSig.localRelativePath,
        imgSig.phash,
        imgSig.colorSig,
        item.productUrl,
        item.shopName || '',
        item.priceText || '',
        sales7dExact,
        item.salesRangeText || '',
        item.gmvRangeText || '',
        originCity,
        warehouse,
        input.operatorName || '',
        input.operatorName || '',
      ]
    );

    await upsertRankSnapshot(item.productId, input.rankType, input.timeRange, item);

    knownProductIds.add(item.productId);
    knownProducts.push({
      product_id: item.productId,
      image_phash: imgSig.phash,
      image_color_sig: imgSig.colorSig,
    });

    summary.insertedCount++;
    summary.details.push({
      productId: item.productId,
      title: item.title,
      outcome: 'inserted',
    });
  }

  return summary;
}

/**
 * 买手处理「疑似同款待审列表」：
 * action = 'ignore' (确认同款，忽略不入库) | 'approve' (非同款，正式入库)
 */
type ReviewAction = 'ignore' | 'approve';

async function tryResolveSimilarReviewItem(
  reviewId: number,
  action: ReviewAction,
  reviewerName: string,
  query: DatabaseQuery,
): Promise<boolean> {
  const result = await query<{ candidate_product_id: string; candidate_payload: any }>(
    `UPDATE similar_review_queue SET review_status = $1, reviewed_by = $2, reviewed_at = NOW()
     WHERE id = $3 AND review_status = 'pending' RETURNING candidate_product_id, candidate_payload`,
    [action === 'approve' ? 'approved' : 'ignored', reviewerName, reviewId],
  );
  const record = result.rows[0];
  if (!record) return false;

  if (action === 'approve') {
    const p = typeof record.candidate_payload === 'string'
      ? JSON.parse(record.candidate_payload) : record.candidate_payload;
    const shopName = p.shopName || '';
    const originCity = (p.originCity || '').trim() || await lookupShopOrigin(shopName, query);
    const warehouse = (p.warehouse || '').trim() || await mapOriginToWarehouse(originCity, query);
    await query(
      `INSERT INTO products (
        product_id, register_date, brand_keyword, category_path, rank_type,
        title, image_url, image_local_path, image_phash, image_color_sig,
        product_url, shop_name, price_text, sales_7d_exact, sales_range_text,
        gmv_range_text, origin_city, warehouse, buyer_name, status, created_by
      ) VALUES (
        $1, CURRENT_DATE, $2, $3, $4,
        $5, $6, $7, $8, $9,
        $10, $11, $12, $13, $14,
        $15, $16, $17, $18, '待挑选', $19
      ) ON CONFLICT (product_id) DO NOTHING`,
      [
        record.candidate_product_id,
        p.brandKeyword || '',
        p.categoryPath || '',
        p.rankType || '总榜',
        p.title || '',
        p.imageUrl || '',
        p.imageLocalPath || '',
        p.imagePhash || '',
        p.imageColorSig || '',
        p.productUrl || '',
        shopName,
        p.priceText || '',
        p.sales7dExact ?? null,
        p.salesRangeText || '',
        p.gmvRangeText || '',
        originCity,
        warehouse,
        reviewerName,
        reviewerName,
      ]
    );
    if (originCity) await rememberShopOrigin(shopName, originCity, 'review', reviewerName, query);
  }

  return true;
}

export async function resolveSimilarReviewItem(reviewId: number, action: ReviewAction, reviewerName: string): Promise<void> {
  const processed = await withDatabaseTransaction((query) => tryResolveSimilarReviewItem(reviewId, action, reviewerName, query));
  if (!processed) throw new Error('待审记录不存在或已处理');
}

export async function resolveSimilarReviewBatch(ids: number[], action: ReviewAction, reviewerName: string) {
  const uniqueIds = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0 && id <= 2147483647);
  let processedCount = 0;
  for (const id of uniqueIds) {
    if (await withDatabaseTransaction((query) => tryResolveSimilarReviewItem(id, action, reviewerName, query))) {
      processedCount++;
    }
  }
  return { processedCount, skippedCount: uniqueIds.length - processedCount, action };
}
