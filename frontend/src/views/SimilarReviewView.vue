<template>
  <div>
    <el-card shadow="never">
      <div class="header-bar">
        <div>
          <h3 style="margin: 0 0 4px">疑似跨店同款待审列表</h3>
          <span v-if="threshold !== null" class="threshold-label">
            当前判定阈值：{{ threshold }}%
          </span>
        </div>

        <el-radio-group v-model="statusFilter" :disabled="resolving" @change="changeStatus">
          <el-radio-button value="pending">待买手审核</el-radio-button>
          <el-radio-button value="ignored">已确认同款(忽略)</el-radio-button>
          <el-radio-button value="approved">非同款(已放行入库)</el-radio-button>
          <el-radio-button value="all">全部记录</el-radio-button>
        </el-radio-group>
      </div>
      <div v-if="statusFilter === 'pending' && pageItems.length" class="review-toolbar">
        <el-checkbox :model-value="allPageSelected" :indeterminate="selectedIds.length > 0 && !allPageSelected"
          :disabled="resolving || loading" @change="selectCurrentPage">
          {{ allPageSelected ? '取消全选' : '全选当前页' }}
        </el-checkbox>
        <span>已选 {{ selectedIds.length }} 项</span>
        <el-button size="small" type="warning" :disabled="!selectedIds.length || resolving || loading" @click="resolveBatch('ignore')">
          批量确认同款（忽略）
        </el-button>
        <el-button size="small" type="success" :disabled="!selectedIds.length || resolving || loading" @click="resolveBatch('approve')">
          批量放行入库
        </el-button>
      </div>
    </el-card>

    <div v-loading="loading" style="margin-top: 14px">
      <el-empty v-if="items.length === 0" description="当前没有待审核的疑似同款商品" />

      <div v-else class="review-grid">
        <el-card v-for="row in pageItems" :key="row.id" shadow="never" class="compare-card">
          <el-checkbox v-if="statusFilter === 'pending' && row.review_status === 'pending'" v-model="selectedIds"
            :value="row.id" :disabled="resolving" :aria-label="`选择 ${parseCandidate(row).title}`" />
          <div class="compare-row">
            <!-- 新抓取候选商品 -->
            <div class="side-box candidate">
              <div class="side-badge new">新抓取上榜商品（待确认）</div>
              <div class="side-body">
                <el-image
                  :src="resolveUploadUrl(parseCandidate(row).imageLocalPath || parseCandidate(row).imageUrl || '')"
                  :preview-src-list="[resolveUploadUrl(parseCandidate(row).imageLocalPath || parseCandidate(row).imageUrl || '')]"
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
                <el-button type="warning" size="small" :disabled="resolving" @click="resolveItem(row.id, 'ignore')">
                  确认同款（忽略）
                </el-button>
                <el-button type="success" size="small" plain :disabled="resolving" @click="resolveItem(row.id, 'approve')">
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
                  :src="resolveUploadUrl(row.matched_image_local_path || '')"
                  :preview-src-list="[resolveUploadUrl(row.matched_image_local_path || '')]"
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
      <el-pagination v-if="items.length > pageSize" class="review-pagination" v-model:current-page="page"
        :page-size="pageSize" :total="items.length" :pager-count="5" :disabled="resolving" layout="prev, pager, next"
        @current-change="selectedIds = []" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import dayjs from 'dayjs';
import { apiClient } from '../api/client';
import { resolveUploadUrl } from '../api/paths';

const emit = defineEmits<{ (e: 'refresh-overview'): void }>();

const statusFilter = ref('pending');
const loading = ref(false);
const items = ref<any[]>([]);
const threshold = ref<number | null>(null);
const page = ref(1);
const pageSize = 20;
const selectedIds = ref<number[]>([]);
const resolving = ref(false);
const pageItems = computed(() => items.value.slice((page.value - 1) * pageSize, page.value * pageSize));
const pendingIds = computed(() => pageItems.value.filter((row) => row.review_status === 'pending').map((row) => row.id));
const allPageSelected = computed(() => pendingIds.value.length > 0 && pendingIds.value.length === selectedIds.value.length);
let listRequest = 0;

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
  const request = ++listRequest;
  loading.value = true;
  try {
    const { data } = await apiClient.get('/reviews', { params: { status: statusFilter.value } });
    if (request !== listRequest) return;
    selectedIds.value = [];
    items.value = data.items || [];
    page.value = Math.min(page.value, Math.max(1, Math.ceil(items.value.length / pageSize)));
  } catch (err: any) {
    if (request === listRequest) ElMessage.error(err.message);
  } finally {
    if (request === listRequest) loading.value = false;
  }
}

function changeStatus() {
  page.value = 1;
  items.value = [];
  selectedIds.value = [];
  loadReviews();
}

function selectCurrentPage(selected: boolean | string | number) {
  selectedIds.value = selected === true ? [...pendingIds.value] : [];
}

async function resolveItem(id: number, action: 'ignore' | 'approve') {
  resolving.value = true;
  try {
    await apiClient.post(`/reviews/${id}/resolve`, { action });
    ElMessage.success(action === 'ignore' ? '已确认为跨店同款并忽略' : '已作为新款正式转入选品数据库');
    await loadReviews();
    emit('refresh-overview');
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    resolving.value = false;
  }
}

async function resolveBatch(action: 'ignore' | 'approve') {
  resolving.value = true;
  try {
    const { data } = await apiClient.post('/reviews/batch-resolve', { ids: selectedIds.value, action });
    ElMessage.success(`已处理 ${data.result.processedCount} 项，跳过 ${data.result.skippedCount} 项`);
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    await loadReviews();
    emit('refresh-overview');
    resolving.value = false;
  }
}

onMounted(() => {
  loadReviews();
  apiClient.get('/system/settings').then(({ data }) => {
    threshold.value = data.similarityThreshold;
  }).catch((error: Error) => ElMessage.error(error.message));
});
</script>

<style scoped>
.header-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}
.threshold-label { color: #64748b; font-size: 13px; }
.review-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.review-toolbar :deep(.el-button) { margin-left: 0; }
.review-pagination { justify-content: flex-end; margin-top: 14px; }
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
  grid-template-columns: minmax(0, 1fr) 200px minmax(0, 1fr);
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
  min-width: 0;
  overflow-wrap: anywhere;
}
@media (max-width: 900px) {
  .compare-row { grid-template-columns: minmax(0, 1fr); }
  .header-bar :deep(.el-radio-group) { row-gap: 6px; }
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
