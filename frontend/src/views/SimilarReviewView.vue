<template>
  <div>
    <el-card shadow="never">
      <div class="header-bar">
        <div>
          <h3 style="margin: 0 0 4px">疑似跨店同款待审列表</h3>
          <span style="font-size: 13px; color: #64748b">
            当不同店铺售卖主图高度相似的服装款式时，系统不会盲目跳过或重复入库，而是放入此列表由买手对比主图后一键确认。
          </span>
        </div>

        <el-radio-group v-model="statusFilter" @change="loadReviews">
          <el-radio-button value="pending">待买手审核</el-radio-button>
          <el-radio-button value="ignored">已确认同款(忽略)</el-radio-button>
          <el-radio-button value="approved">非同款(已放行入库)</el-radio-button>
          <el-radio-button value="all">全部记录</el-radio-button>
        </el-radio-group>
      </div>
    </el-card>

    <div v-loading="loading" style="margin-top: 14px">
      <el-empty v-if="items.length === 0" description="当前没有待审核的疑似同款商品" />

      <div v-else class="review-grid">
        <el-card v-for="row in items" :key="row.id" shadow="never" class="compare-card">
          <div class="compare-row">
            <!-- 新抓取候选商品 -->
            <div class="side-box candidate">
              <div class="side-badge new">新抓取上榜商品（待确认）</div>
              <div class="side-body">
                <el-image
                  :src="parseCandidate(row).imageLocalPath || parseCandidate(row).imageUrl"
                  :preview-src-list="[parseCandidate(row).imageLocalPath || parseCandidate(row).imageUrl]"
                  preview-teleported
                  fit="cover"
                  class="compare-img"
                />
                <div class="side-info">
                  <a :href="parseCandidate(row).productUrl" target="_blank" class="item-title">
                    {{ parseCandidate(row).title }}
                  </a>
                  <div>店铺：<strong>{{ parseCandidate(row).shopName }}</strong></div>
                  <div>
                    售价：<span class="price">{{ parseCandidate(row).priceText }}</span> ｜ 罗盘销量：{{
                      parseCandidate(row).salesRangeText || '-'
                    }}
                  </div>
                  <div>
                    发货地：{{ parseCandidate(row).originCity || '未获取' }} → 推导归属仓：{{
                      parseCandidate(row).warehouse || '待匹配'
                    }}
                  </div>
                </div>
              </div>
            </div>

            <!-- 相似度徽章与操作区 -->
            <div class="center-score">
              <el-progress
                type="dashboard"
                :percentage="Math.min(100, Number(row.similarity_score || 0))"
                :width="92"
                color="#f59e0b"
              />
              <div class="sim-label">主图视觉相似度</div>

              <div v-if="row.review_status === 'pending'" class="decision-btns">
                <el-button type="warning" size="small" @click="resolveItem(row.id, 'ignore')">
                  确认同款（忽略）
                </el-button>
                <el-button type="success" size="small" plain @click="resolveItem(row.id, 'approve')">
                  非同款（正式入库）
                </el-button>
              </div>
              <div v-else class="reviewed-tag">
                <el-tag :type="row.review_status === 'ignored' ? 'info' : 'success'">
                  {{ row.review_status === 'ignored' ? '已确认同款忽略' : '已作为新款入库' }}
                </el-tag>
                <div style="font-size: 11px; color: #94a3b8; margin-top: 4px">
                  审核人: {{ row.reviewed_by }}
                </div>
              </div>
            </div>

            <!-- 库内已登记原款 -->
            <div class="side-box existing">
              <div class="side-badge matched">选品库内已有款式</div>
              <div class="side-body">
                <el-image
                  :src="row.matched_image_local_path"
                  :preview-src-list="[row.matched_image_local_path]"
                  preview-teleported
                  fit="cover"
                  class="compare-img"
                />
                <div class="side-info">
                  <a :href="row.matched_product_url" target="_blank" class="item-title">
                    {{ row.matched_title || `商品ID: ${row.matched_product_id}` }}
                  </a>
                  <div>店铺：<strong>{{ row.matched_shop_name || '-' }}</strong></div>
                  <div>
                    售价：<span class="price">{{ row.matched_price_text || '-' }}</span> ｜ 款式编码：{{
                      row.matched_style_code || '未填'
                    }}
                  </div>
                  <div>
                    首次登记：{{ formatDate(row.matched_register_date) }} ｜ 买手：{{
                      row.matched_buyer_name || '-'
                    }}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </el-card>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import dayjs from 'dayjs';
import { apiClient } from '../api/client';

const emit = defineEmits<{ (e: 'refresh-overview'): void }>();

const statusFilter = ref('pending');
const loading = ref(false);
const items = ref<any[]>([]);

function parseCandidate(row: any) {
  if (!row.candidate_payload) return {};
  return typeof row.candidate_payload === 'string'
    ? JSON.parse(row.candidate_payload)
    : row.candidate_payload;
}

function formatDate(val: string) {
  return val ? dayjs(val).format('YYYY-MM-DD') : '-';
}

async function loadReviews() {
  loading.value = true;
  try {
    const { data } = await apiClient.get('/reviews', { params: { status: statusFilter.value } });
    items.value = data.items || [];
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    loading.value = false;
  }
}

async function resolveItem(id: number, action: 'ignore' | 'approve') {
  try {
    await apiClient.post(`/reviews/${id}/resolve`, { action });
    ElMessage.success(action === 'ignore' ? '已确认为跨店同款并忽略' : '已作为新款正式转入选品数据库');
    await loadReviews();
    emit('refresh-overview');
  } catch (err: any) {
    ElMessage.error(err.message);
  }
}

onMounted(loadReviews);
</script>

<style scoped>
.header-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}
.review-grid {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.compare-card {
  border-radius: 10px;
}
.compare-row {
  display: grid;
  grid-template-columns: 1fr 200px 1fr;
  gap: 16px;
  align-items: center;
}
.side-box {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 12px;
  background: #f8fafc;
}
.side-badge {
  display: inline-block;
  font-size: 12px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 4px;
  margin-bottom: 10px;
}
.side-badge.new {
  background: #dbeafe;
  color: #1d4ed8;
}
.side-badge.matched {
  background: #f1f5f9;
  color: #475569;
}
.side-body {
  display: flex;
  gap: 12px;
}
.compare-img {
  width: 104px;
  height: 104px;
  border-radius: 8px;
  flex-shrink: 0;
  border: 1px solid #cbd5e1;
}
.side-info {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
  color: #475569;
}
.item-title {
  font-weight: 600;
  color: #0f172a;
  text-decoration: none;
}
.item-title:hover {
  color: #2563eb;
}
.price {
  color: #dc2626;
  font-weight: 700;
}
.center-score {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}
.sim-label {
  font-size: 12px;
  color: #64748b;
  margin-bottom: 10px;
}
.decision-btns {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}
.decision-btns .el-button {
  margin-left: 0 !important;
}
</style>
