<template>
  <div>
    <!-- 多维筛选与导出工具栏 -->
    <el-card shadow="never">
      <el-row :gutter="12" align="middle">
        <el-col :span="5">
          <el-input
            v-model="filters.keyword"
            placeholder="搜索标题 / 店铺 / 款式编码 / 商品ID"
            clearable
            @keyup.enter="loadProducts(1)"
          />
        </el-col>
        <el-col :span="3">
          <el-input
            v-model="filters.brandKeyword"
            placeholder="品牌词(如jeepspirit)"
            clearable
            @keyup.enter="loadProducts(1)"
          />
        </el-col>
        <el-col :span="3">
          <el-select v-model="filters.warehouse" placeholder="归属仓/发货仓" clearable style="width: 100%">
            <el-option v-for="w in warehouseOptions" :key="w" :label="w" :value="w" />
          </el-select>
        </el-col>
        <el-col :span="3">
          <el-select v-model="filters.status" placeholder="已挑选安排" clearable style="width: 100%">
            <el-option v-for="st in statusOptions" :key="st" :label="st" :value="st" />
          </el-select>
        </el-col>
        <el-col :span="5">
          <el-date-picker
            v-model="dateRange"
            type="daterange"
            value-format="YYYY-MM-DD"
            range-separator="至"
            start-placeholder="开始日期"
            end-placeholder="结束日期"
            style="width: 100%"
          />
        </el-col>
        <el-col :span="5" style="display: flex; gap: 8px; justify-content: flex-end">
          <el-button type="primary" @click="loadProducts(1)">筛选查询</el-button>
          <el-button @click="resetFilters">重置</el-button>
          <el-button type="success" :loading="exporting" @click="exportExcel">
            导出带图 Excel
          </el-button>
        </el-col>
      </el-row>
    </el-card>

    <!-- 选品数据库表格（完全对齐截图5列结构，支持团队买手直接行内编辑） -->
    <el-card shadow="never" style="margin-top: 14px">
      <div style="margin-bottom: 10px; font-size: 12px; color: #64748b">
        提示：表格内「近7天销量、同行发货地、货品成本、发货仓、款式编码、买手、备注、已挑选安排」修改后失焦即自动保存到共享数据库；修改「同行发货地」会自动按规则推导「发货仓」。
      </div>

      <el-table v-loading="loading" :data="items" border stripe size="small">
        <el-table-column label="日期" width="90" align="center">
          <template #default="{ row }">
            {{ formatShortDate(row.register_date) }}
          </template>
        </el-table-column>

        <el-table-column label="主图" width="92" align="center">
          <template #default="{ row }">
            <el-image
              :src="row.image_local_path || row.image_url"
              :preview-src-list="[row.image_local_path || row.image_url]"
              preview-teleported
              fit="cover"
              style="width: 66px; height: 66px; border-radius: 6px; border: 1px solid #e2e8f0"
            />
          </template>
        </el-table-column>

        <el-table-column label="链接 & 商品标题" min-width="250">
          <template #default="{ row }">
            <div style="display: flex; flex-direction: column; gap: 4px">
              <a :href="row.product_url" target="_blank" class="prod-link">{{ row.title }}</a>
              <div style="display: flex; gap: 6px; align-items: center">
                <el-tag size="small" effect="plain">{{ row.brand_keyword || '未标品牌' }}</el-tag>
                <el-button size="small" link type="primary" @click="copyUrl(row.product_url)">
                  复制链接
                </el-button>
                <el-button size="small" link @click="openSnapshots(row)">上榜轨迹</el-button>
              </div>
            </div>
          </template>
        </el-table-column>

        <el-table-column prop="shop_name" label="店铺名" width="165" />

        <el-table-column label="近7天销量" width="135" align="center">
          <template #default="{ row }">
            <el-input
              v-model="row.sales_7d_exact"
              size="small"
              placeholder="待买手手填"
              @change="patchField(row, 'sales_7d_exact', row.sales_7d_exact)"
            />
            <div v-if="row.sales_range_text" class="range-hint">
              罗盘: {{ row.sales_range_text }}
            </div>
          </template>
        </el-table-column>

        <el-table-column label="同行销售价" width="105" align="center">
          <template #default="{ row }">
            <el-input
              v-model="row.price_text"
              size="small"
              @change="patchField(row, 'price_text', row.price_text)"
            />
          </template>
        </el-table-column>

        <el-table-column label="同行发货地" width="115" align="center">
          <template #default="{ row }">
            <el-input
              v-model="row.origin_city"
              size="small"
              placeholder="如 泉州"
              @change="patchOriginCity(row)"
            />
          </template>
        </el-table-column>

        <el-table-column label="货品成本" width="105" align="center">
          <template #default="{ row }">
            <el-input
              v-model="row.cost_price"
              size="small"
              placeholder="成本价"
              @change="patchField(row, 'cost_price', row.cost_price)"
            />
          </template>
        </el-table-column>

        <el-table-column label="发货仓(归属仓)" width="125" align="center">
          <template #default="{ row }">
            <el-select
              v-model="row.warehouse"
              size="small"
              filterable
              allow-create
              placeholder="自动推导"
              @change="patchField(row, 'warehouse', row.warehouse)"
            >
              <el-option v-for="w in warehouseOptions" :key="w" :label="w" :value="w" />
            </el-select>
          </template>
        </el-table-column>

        <el-table-column label="款式编码" width="135" align="center">
          <template #default="{ row }">
            <el-input
              v-model="row.style_code"
              size="small"
              placeholder="填写款号"
              @change="patchField(row, 'style_code', row.style_code)"
            />
          </template>
        </el-table-column>

        <el-table-column label="买手" width="110" align="center">
          <template #default="{ row }">
            <el-input
              v-model="row.buyer_name"
              size="small"
              @change="patchField(row, 'buyer_name', row.buyer_name)"
            />
          </template>
        </el-table-column>

        <el-table-column label="备注" min-width="150">
          <template #default="{ row }">
            <el-input
              v-model="row.remark"
              size="small"
              placeholder="添加备注"
              @change="patchField(row, 'remark', row.remark)"
            />
          </template>
        </el-table-column>

        <el-table-column label="已挑选安排" width="130" align="center" fixed="right">
          <template #default="{ row }">
            <el-select
              v-model="row.status"
              size="small"
              @change="patchField(row, 'status', row.status)"
            >
              <el-option v-for="st in statusOptions" :key="st" :label="st" :value="st" />
            </el-select>
          </template>
        </el-table-column>

        <el-table-column label="操作" width="72" align="center" fixed="right">
          <template #default="{ row }">
            <el-popconfirm title="确定从数据库删除该商品记录吗？" @confirm="removeRow(row.id)">
              <template #reference>
                <el-button size="small" type="danger" link>删除</el-button>
              </template>
            </el-popconfirm>
          </template>
        </el-table-column>
      </el-table>

      <div style="margin-top: 14px; display: flex; justify-content: flex-end">
        <el-pagination
          v-model:current-page="page"
          v-model:page-size="pageSize"
          :total="total"
          :page-sizes="[20, 50, 100]"
          layout="total, sizes, prev, pager, next"
          @current-change="loadProducts"
          @size-change="() => loadProducts(1)"
        />
      </div>
    </el-card>

    <!-- 历史上榜轨迹弹窗 -->
    <el-dialog v-model="snapshotDialog" :title="`上榜轨迹 - ${snapshotTitle}`" width="560px">
      <el-table :data="snapshots" border size="small">
        <el-table-column label="上榜日期" width="120">
          <template #default="{ row }">{{ formatFullDate(row.snapshot_date) }}</template>
        </el-table-column>
        <el-table-column prop="rank_type" label="榜单类型" width="100" />
        <el-table-column prop="rank_position" label="排名" width="80" align="center" />
        <el-table-column prop="sales_range_text" label="当日销量区间" />
        <el-table-column prop="gmv_range_text" label="支付金额区间" />
      </el-table>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import dayjs from 'dayjs';
import { apiClient } from '../api/client';

const emit = defineEmits<{ (e: 'refresh-overview'): void }>();

const statusOptions = ['待挑选', '已挑选安排', '打样核价中', '已上架', '暂不跟进'];
const warehouseOptions = ref<string[]>([
  '泉州仓',
  '广州仓',
  '杭州仓',
  '常熟仓',
  '武汉仓',
  '成都仓',
  '青岛仓',
]);

const filters = reactive({
  keyword: '',
  brandKeyword: '',
  warehouse: '',
  status: '',
});
const dateRange = ref<[string, string] | null>(null);

const loading = ref(false);
const exporting = ref(false);
const items = ref<any[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = ref(20);

const snapshotDialog = ref(false);
const snapshotTitle = ref('');
const snapshots = ref<any[]>([]);

function formatShortDate(val: string) {
  return dayjs(val).format('MM.DD');
}
function formatFullDate(val: string) {
  return dayjs(val).format('YYYY-MM-DD');
}

function buildQueryParams() {
  return {
    page: page.value,
    pageSize: pageSize.value,
    keyword: filters.keyword || undefined,
    brandKeyword: filters.brandKeyword || undefined,
    warehouse: filters.warehouse || undefined,
    status: filters.status || undefined,
    startDate: dateRange.value?.[0] || undefined,
    endDate: dateRange.value?.[1] || undefined,
  };
}

async function loadProducts(targetPage = page.value) {
  page.value = targetPage;
  loading.value = true;
  try {
    const { data } = await apiClient.get('/products', { params: buildQueryParams() });
    items.value = data.items || [];
    total.value = data.total || 0;
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    loading.value = false;
  }
}

function resetFilters() {
  filters.keyword = '';
  filters.brandKeyword = '';
  filters.warehouse = '';
  filters.status = '';
  dateRange.value = null;
  loadProducts(1);
}

async function patchField(row: any, field: string, value: any) {
  try {
    const { data } = await apiClient.patch(`/products/${row.id}`, { [field]: value });
    if (data.item) Object.assign(row, data.item);
    ElMessage.success({ message: '已保存', duration: 1000 });
  } catch (err: any) {
    ElMessage.error(err.message);
  }
}

async function patchOriginCity(row: any) {
  try {
    const { data } = await apiClient.patch(`/products/${row.id}`, {
      origin_city: row.origin_city,
    });
    if (data.item) Object.assign(row, data.item);
    ElMessage.success({
      message: data.item?.warehouse
        ? `已保存发货地并自动匹配归属仓：${data.item.warehouse}`
        : '已保存发货地',
      duration: 1800,
    });
  } catch (err: any) {
    ElMessage.error(err.message);
  }
}

async function removeRow(id: number) {
  await apiClient.delete(`/products/${id}`);
  ElMessage.success('已删除');
  loadProducts();
  emit('refresh-overview');
}

function copyUrl(url: string) {
  navigator.clipboard.writeText(url);
  ElMessage.success('商品链接已复制');
}

async function openSnapshots(row: any) {
  snapshotTitle.value = row.title;
  const { data } = await apiClient.get(`/products/${row.product_id}/snapshots`);
  snapshots.value = data.items || [];
  snapshotDialog.value = true;
}

async function exportExcel() {
  exporting.value = true;
  try {
    const resp = await apiClient.get('/products/export/excel', {
      params: buildQueryParams(),
      responseType: 'blob',
    });
    const blobUrl = URL.createObjectURL(new Blob([resp.data]));
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `抖音罗盘选品登记_${dayjs().format('YYYY-MM-DD')}.xlsx`;
    a.click();
    URL.revokeObjectURL(blobUrl);
    ElMessage.success('带主图 Excel 导出成功');
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    exporting.value = false;
  }
}

onMounted(async () => {
  loadProducts(1);
  try {
    const { data } = await apiClient.get('/warehouse-rules');
    const names = Array.from(new Set((data.items || []).map((r: any) => r.warehouse_name))) as string[];
    if (names.length > 0) warehouseOptions.value = names;
  } catch {
    // Use defaults
  }
});
</script>

<style scoped>
.prod-link {
  color: #1e293b;
  text-decoration: none;
  font-weight: 500;
  line-height: 1.35;
}
.prod-link:hover {
  color: #2563eb;
  text-decoration: underline;
}
.range-hint {
  font-size: 11px;
  color: #94a3b8;
  margin-top: 2px;
}
</style>
