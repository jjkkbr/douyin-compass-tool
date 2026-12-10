<template>
  <div>
    <!-- 搜索条件面板（1:1 还原抖音电商罗盘·商品榜单筛选维度） -->
    <el-card shadow="never" class="filter-card">
      <div class="top-row">
        <div class="title-area">
          <h3>抖音商品榜单 TOP200 实时检索</h3>
        </div>

        <el-radio-group v-model="searchForm.timeRange" size="small" @change="handleSearch">
          <el-radio-button value="实时">实时</el-radio-button>
          <el-radio-button value="近1天">近1天</el-radio-button>
          <el-radio-button value="近7天">近7天</el-radio-button>
          <el-radio-button value="近30天">近30天</el-radio-button>
        </el-radio-group>
      </div>

      <!-- 榜单类型切换（点击切换榜单时自动触发同步搜索） -->
      <el-tabs v-model="searchForm.rankType" class="rank-tabs" @tab-change="handleSearch">
        <el-tab-pane v-for="rt in rankTypes" :key="rt" :label="rt" :name="rt" />
      </el-tabs>

      <!-- 核心过滤表单 -->
      <el-row :gutter="14" align="middle" style="margin-top: 8px">
        <el-col :span="7">
          <div class="field-label">品牌 / 商品名关键词</div>
          <el-input
            v-model="searchForm.brandKeyword"
            placeholder="输入品牌词（如 jeepspirit），回车检索"
            clearable
            @keyup.enter="handleSearch"
          >
            <template #prefix><el-icon><Search /></el-icon></template>
          </el-input>
        </el-col>

        <el-col :span="7">
          <div class="field-label">行业类目（支持下拉或直接输入任意类目路径）</div>
          <el-select
            v-model="searchForm.categoryPath"
            filterable
            allow-create
            default-first-option
            style="width: 100%"
            placeholder="选择或输入类目，如 服饰内衣 / 服装 / 男装 / T恤"
          >
            <el-option v-for="cat in categoryPresets" :key="cat" :label="cat" :value="cat" />
          </el-select>
        </el-col>

        <el-col :span="3">
          <div class="field-label">品牌类型</div>
          <el-select v-model="searchForm.brandType" style="width: 100%">
            <el-option label="不限" value="不限" />
            <el-option label="知名品牌" value="知名品牌" />
            <el-option label="非知名品牌" value="非知名品牌" />
          </el-select>
        </el-col>

        <el-col :span="3">
          <div class="field-label">价格带</div>
          <el-select v-model="searchForm.priceBand" style="width: 100%">
            <el-option label="不限" value="不限" />
            <el-option label="0-40" value="0-40" />
            <el-option label="40-70" value="40-70" />
            <el-option label="70-99" value="70-99" />
            <el-option label="99-150" value="99-150" />
            <el-option label="150以上" value="150以上" />
          </el-select>
        </el-col>

        <el-col :span="4">
          <div class="field-label">返回条数上限</div>
          <div style="display: flex; gap: 8px">
            <el-select v-model="searchForm.maxItems" style="width: 95px">
              <el-option :value="10" label="前10条" />
              <el-option :value="20" label="前20条" />
              <el-option :value="50" label="前50条" />
              <el-option :value="100" label="前100条" />
              <el-option :value="200" label="TOP200" />
            </el-select>
            <el-button type="primary" :loading="searching" @click="handleSearch">
              搜索榜单
            </el-button>
          </div>
        </el-col>
      </el-row>

      <div class="quick-brands">
        <span>常用检索快捷词：</span>
        <el-tag
          v-for="kw in ['jeepspirit', '罗蒙', '骆驼', '北面', '白小T', '波司登']"
          :key="kw"
          size="small"
          effect="plain"
          style="cursor: pointer"
          @click="
            searchForm.brandKeyword = kw;
            handleSearch();
          "
        >
          {{ kw }}
        </el-tag>
      </div>
    </el-card>

    <!-- 一键登记操作栏与搜索结果表格 -->
    <el-card shadow="never" style="margin-top: 14px">
      <div class="action-bar">
        <div class="result-summary">
          <span>
            共检索到 <strong>{{ results.length }}</strong> 件上榜商品
          </span>
          <el-tag v-if="results.length > 0" size="small" type="success" style="margin-left: 8px">
            抖店罗盘实时同步
          </el-tag>
        </div>

        <div class="register-btns">
          <el-button
            type="success"
            :disabled="selectedRows.length === 0"
            :loading="registering"
            @click="handleRegisterSelected"
          >
            一键登记已勾选 ({{ selectedRows.length }} 件)
          </el-button>

          <el-dropdown split-button type="primary" :loading="registering" @click="handleRegisterTopN(10)">
            一键登记榜单前 10 件
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item @click="handleRegisterTopN(5)">一键登记前 5 件</el-dropdown-item>
                <el-dropdown-item @click="handleRegisterTopN(20)">一键登记前 20 件</el-dropdown-item>
                <el-dropdown-item @click="handleRegisterTopN(results.length)">
                  一键登记当前全部 ({{ results.length }} 件)
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </div>

      <p v-if="searching || collectorQueueText" class="queue-hint" role="status">
        {{ collectorQueueText || '检索请求已提交，正在等待结果。' }}
      </p>
      <el-table
        ref="tableRef"
        v-loading="searching"
        :data="results"
        border
        stripe
        row-key="productId"
        @selection-change="onSelectionChange"
      >
        <el-table-column type="selection" width="46" align="center" />
        <el-table-column prop="rankPosition" label="排名" width="68" align="center" />

        <el-table-column label="商品信息" min-width="330">
          <template #default="{ row }">
            <div class="prod-cell">
              <el-image
                :src="resolveThumbUrl(row.imageUrl)"
                :preview-src-list="[resolveFullUrl(row.imageUrl)]"
                preview-teleported
                lazy
                fit="cover"
                class="prod-thumb"
              />
              <div class="prod-meta">
                <a :href="row.productUrl" target="_blank" class="prod-title">{{ row.title }}</a>
                <div class="prod-sub">
                  <span class="price-pill">价格带 {{ row.priceText || '-' }}</span>
                  <span class="id-text">ID: {{ row.productId }}</span>
                </div>
              </div>
            </div>
          </template>
        </el-table-column>

        <el-table-column prop="shopName" label="店铺名称" min-width="180" />
        <el-table-column prop="gmvRangeText" label="用户支付金额" width="140" align="center" />
        <el-table-column prop="clickRangeText" label="点击次数" width="120" align="center" />
        <el-table-column prop="salesRangeText" label="成交件数(榜单区间)" width="150" align="center" />
        <el-table-column prop="conversionRateText" label="成交转化率" width="115" align="center" />

        <el-table-column label="库内去重预检" width="150" align="center">
          <template #default="{ row }">
            <el-tag v-if="row.dedupStatus === 'registered'" type="info">已入库(自动跳过)</el-tag>
            <el-tag v-else-if="row.dedupStatus === 'pending_review'" type="warning">
              疑似同款待审
            </el-tag>
            <el-tag v-else-if="row.dedupStatus === 'ignored_duplicate'" type="danger">
              已确认同款忽略
            </el-tag>
            <el-tag v-else type="success" effect="plain">新上榜可登记</el-tag>
          </template>
        </el-table-column>

        <el-table-column label="单款操作" width="120" align="center" fixed="right">
          <template #default="{ row }">
            <el-button
              size="small"
              type="primary"
              link
              :disabled="row.dedupStatus === 'registered'"
              @click="registerItems([row])"
            >
              立即登记
            </el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { ElMessage, ElNotification } from 'element-plus';
import { apiClient } from '../api/client';
import { collectorQueueText, refreshCollectorQueue } from '../api/collectorStatus';
import { appBaseUrl, resolveUploadUrl } from '../api/paths';

const emit = defineEmits<{
  (e: 'refresh-overview'): void;
  (e: 'open-compass-login'): void;
}>();

const rankTypes = [
  '总榜',
  '搜索榜',
  '直播榜',
  '商品卡榜',
  '达人带货榜',
  '短视频榜',
  '实时爆品挖掘榜',
  '同行低价榜',
];

const categoryPresets = [
  '全部',
  '服饰内衣 / 服装 / 男装',
  '服饰内衣 / 服装 / 男装 / T恤',
  '服饰内衣 / 服装 / 男装 / 夹克',
  '服饰内衣 / 服装 / 男装 / 卫衣',
  '服饰内衣 / 服装 / 男装 / 休闲裤',
  '服饰内衣 / 服装 / 男装 / 羽绒服',
  '服饰内衣 / 服装 / 男装 / 衬衫',
  '服饰内衣 / 服装 / 女装',
  '鞋靴箱包 / 男鞋',
  '运动户外 / 户外服装 / 冲锋衣裤',
];

const searchForm = reactive({
  brandKeyword: 'jeepspirit',
  categoryPath: '服饰内衣 / 服装 / 男装',
  rankType: '总榜',
  timeRange: '近7天',
  brandType: '不限',
  priceBand: '不限',
  maxItems: 20,
  mode: 'live' as 'live' | 'demo',
});

const searching = ref(false);
const registering = ref(false);
const results = ref<any[]>([]);
const selectedRows = ref<any[]>([]);
const lastSourceMode = ref<'live' | 'demo'>('live');

function onSelectionChange(rows: any[]) {
  selectedRows.value = rows;
}

function resolveThumbUrl(url: string): string {
  if (!url) return '';
  if (url.startsWith('data:')) return url;
  if (url.startsWith('/')) return resolveUploadUrl(url);
  return `${appBaseUrl}api/proxy-image?mode=thumb&url=${encodeURIComponent(url)}`;
}

function resolveFullUrl(url: string): string {
  if (!url) return '';
  if (url.startsWith('data:')) return url;
  if (url.startsWith('/')) return resolveUploadUrl(url);
  return `${appBaseUrl}api/proxy-image?mode=full&url=${encodeURIComponent(url)}`;
}

async function handleSearch() {
  if (searching.value) return;
  searching.value = true;
  try {
    const { data } = await apiClient.post('/compass/search', searchForm);
    results.value = data.items || [];
    lastSourceMode.value = data.sourceMode;
    emit('refresh-overview');
  } catch (err: any) {
    ElMessage.warning(err.message);
    if (err.message?.includes('尚未登录') || err.message?.includes('扫码')) {
      emit('open-compass-login');
    }
  } finally {
    searching.value = false;
    void refreshCollectorQueue();
  }
}

async function registerItems(itemsToRegister: any[]) {
  if (itemsToRegister.length === 0) {
    ElMessage.warning('没有可登记的商品');
    return;
  }
  registering.value = true;
  try {
    const { data } = await apiClient.post('/products/register-batch', {
      items: itemsToRegister,
      brandKeyword: searchForm.brandKeyword,
      categoryPath: searchForm.categoryPath,
      rankType: searchForm.rankType,
      timeRange: searchForm.timeRange,
      sourceMode: lastSourceMode.value,
    });
    const s = data.summary;
    ElNotification({
      title: '一键登记执行完成',
      type: 'success',
      duration: 6000,
      message: `提交 ${s.totalSubmitted} 款：新增入库 ${s.insertedCount} 款，识别跨店疑似同款进入待审列表 ${s.reviewQueueCount} 款，精确重复自动跳过 ${s.skippedDuplicateCount} 款。`,
    });
    // Refresh dedup tags on current table
    await handleSearch();
    emit('refresh-overview');
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    registering.value = false;
  }
}

function handleRegisterSelected() {
  registerItems(selectedRows.value);
}

function handleRegisterTopN(n: number) {
  if (results.value.length === 0) {
    ElMessage.warning('请先执行榜单搜索');
    return;
  }
  registerItems(results.value.slice(0, n));
}
</script>

<style scoped>
.queue-hint {
  margin: 0 0 10px;
  color: #6b4900;
  font-size: 13px;
}
.filter-card {
  border-radius: 10px;
}
.top-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.title-area {
  display: flex;
  align-items: center;
  gap: 14px;
}
.title-area h3 {
  margin: 0;
  font-size: 17px;
}
.field-label {
  font-size: 12px;
  color: #64748b;
  margin-bottom: 5px;
}
.quick-brands {
  margin-top: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: #64748b;
}
.action-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}
.register-btns {
  display: flex;
  gap: 10px;
}
.prod-cell {
  display: flex;
  gap: 10px;
  align-items: center;
}
.prod-thumb {
  width: 62px;
  height: 62px;
  border-radius: 6px;
  flex-shrink: 0;
  border: 1px solid #e2e8f0;
}
.prod-meta {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.prod-title {
  color: #1e293b;
  font-weight: 500;
  text-decoration: none;
  line-height: 1.4;
}
.prod-title:hover {
  color: #2563eb;
  text-decoration: underline;
}
.prod-sub {
  display: flex;
  gap: 10px;
  align-items: center;
  font-size: 12px;
}
.price-pill {
  color: #dc2626;
  font-weight: 600;
}
.id-text {
  color: #94a3b8;
}
</style>
