<template>
  <div>
    <el-card shadow="never">
      <div style="display: flex; justify-content: space-between; align-items: center">
        <div>
          <h3 style="margin: 0 0 4px">定时自动采集收入任务</h3>
          <span style="font-size: 13px; color: #64748b">
            设定目标品牌、行业类目与榜单前 N 件，系统按计划自动检索并完成去重登记；异常或登录失效自动触发工具内提醒。
          </span>
        </div>
        <div style="display: flex; gap: 10px">
          <el-button @click="openLogsDrawer()">查看执行日志</el-button>
          <el-button type="primary" @click="openCreateDialog">新建定时采集任务</el-button>
        </div>
      </div>
    </el-card>

    <el-card shadow="never" style="margin-top: 14px">
      <el-table v-loading="loading" :data="tasks" border stripe>
        <el-table-column prop="task_name" label="任务名称" min-width="180" />
        <el-table-column prop="brand_keyword" label="搜索品牌" width="140">
          <template #default="{ row }">
            <el-tag effect="plain">{{ row.brand_keyword }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="category_path" label="行业类目" min-width="200" />
        <el-table-column prop="rank_type" label="榜单类型" width="110" align="center" />
        <el-table-column prop="time_range" label="时间维度" width="100" align="center" />
        <el-table-column label="自动收入前N件" width="130" align="center">
          <template #default="{ row }">前 {{ row.top_n }} 件</template>
        </el-table-column>
        <el-table-column prop="cron_expr" label="定时Cron表达式" width="140" align="center" />
        <el-table-column label="最近运行时间" width="165" align="center">
          <template #default="{ row }">
            {{ row.last_run_at ? formatTime(row.last_run_at) : '尚未执行' }}
          </template>
        </el-table-column>
        <el-table-column label="启用状态" width="100" align="center">
          <template #default="{ row }">
            <el-switch v-model="row.is_enabled" @change="toggleEnabled(row)" />
          </template>
        </el-table-column>
        <el-table-column label="操作" width="238" align="center" fixed="right">
          <template #default="{ row }">
            <el-button
              size="small"
              type="primary"
              link
              :loading="runningId === row.id"
              @click="runNow(row.id, 'live')"
            >
              立即执行
            </el-button>
            <el-button size="small" link type="primary" @click="openEditDialog(row)">编辑</el-button>
            <el-button size="small" link @click="openLogsDrawer(row.id)">日志</el-button>
            <el-popconfirm title="确认删除该定时任务？" @confirm="deleteTask(row.id)">
              <template #reference>
                <el-button size="small" type="danger" link>删除</el-button>
              </template>
            </el-popconfirm>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-dialog v-model="dialogVisible" :title="editingId === null ? '新建定时自动采集任务' : '编辑定时自动采集任务'"
      width="min(540px, 94vw)" :close-on-click-modal="!savingTask">
      <el-form :model="form" label-position="top" @submit.prevent="saveTask">
        <el-form-item label="任务名称">
          <el-input v-model="form.taskName" placeholder="如：JeepSpirit男装每日TOP20" />
        </el-form-item>
        <el-form-item label="搜索品牌词">
          <el-input v-model="form.brandKeyword" placeholder="如：jeepspirit" />
        </el-form-item>
        <el-form-item label="行业类目">
          <el-select
            v-model="form.categoryPath"
            filterable
            allow-create
            style="width: 100%"
          >
            <el-option value="全部" label="全部" />
            <el-option value="服饰内衣 / 服装 / 男装" label="服饰内衣 / 服装 / 男装" />
            <el-option value="服饰内衣 / 服装 / 男装 / T恤" label="服饰内衣 / 服装 / 男装 / T恤" />
            <el-option value="服饰内衣 / 服装 / 男装 / 夹克" label="服饰内衣 / 服装 / 男装 / 夹克" />
            <el-option value="服饰内衣 / 服装 / 男装 / 卫衣" label="服饰内衣 / 服装 / 男装 / 卫衣" />
            <el-option value="服饰内衣 / 服装 / 男装 / 休闲裤" label="服饰内衣 / 服装 / 男装 / 休闲裤" />
          </el-select>
        </el-form-item>
        <el-form-item label="榜单与时间">
          <div style="display: flex; gap: 10px; width: 100%">
            <el-select v-model="form.rankType" style="flex: 1">
              <el-option value="总榜" label="总榜" />
              <el-option value="搜索榜" label="搜索榜" />
              <el-option value="商品卡榜" label="商品卡榜" />
              <el-option value="直播榜" label="直播榜" />
              <el-option value="短视频榜" label="短视频榜" />
            </el-select>
            <el-select v-model="form.timeRange" style="flex: 1">
              <el-option value="近1天" label="近1天" />
              <el-option value="近7天" label="近7天" />
              <el-option value="近30天" label="近30天" />
            </el-select>
          </div>
        </el-form-item>
        <el-form-item label="每次收入前 N 件">
          <el-input-number v-model="form.topN" :min="1" :max="200" />
        </el-form-item>
        <el-form-item label="每日执行时间">
          <div style="display: flex; gap: 10px; align-items: center; width: 100%">
            <el-input
              v-model="dailyTime"
              type="time"
              aria-label="每日执行时间"
              style="width: 132px"
              @change="syncCronFromDailyTime"
            />
            <el-input v-model="form.cronExpr" placeholder="Cron 表达式" aria-label="Cron 表达式" style="flex: 1"
              @change="dailyTime = dailyTimeFromCron(form.cronExpr)" />
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button :disabled="savingTask" @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="savingTask" @click="saveTask">{{ editingId === null ? '保存并启用' : '保存修改' }}</el-button>
      </template>
    </el-dialog>

    <!-- 执行日志抽屉 -->
    <el-drawer v-model="logsDrawer" title="定时采集执行日志" size="680px">
      <el-table :data="logs" border size="small">
        <el-table-column label="执行时间" width="145">
          <template #default="{ row }">{{ formatTime(row.run_time) }}</template>
        </el-table-column>
        <el-table-column prop="task_name" label="任务名称" min-width="140" />
        <el-table-column label="状态" width="75" align="center">
          <template #default="{ row }">
            <el-tag :type="row.status === 'success' ? 'success' : 'danger'" size="small">
              {{ row.status === 'success' ? '成功' : '异常' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="fetched_count" label="抓取" width="60" align="center" />
        <el-table-column prop="inserted_count" label="新入库" width="68" align="center" />
        <el-table-column prop="review_count" label="进待审" width="68" align="center" />
        <el-table-column prop="skipped_count" label="跳过" width="60" align="center" />
        <el-table-column prop="error_msg" label="异常原因" min-width="150" show-overflow-tooltip />
      </el-table>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import dayjs from 'dayjs';
import { apiClient } from '../api/client';

const emit = defineEmits<{ (e: 'refresh-overview'): void }>();

const loading = ref(false);
const tasks = ref<any[]>([]);
const dialogVisible = ref(false);
const logsDrawer = ref(false);
const logs = ref<any[]>([]);
const runningId = ref<number | null>(null);
const dailyTime = ref('09:00');
const editingId = ref<number | null>(null);
const savingTask = ref(false);

const defaultTask = {
  taskName: 'JeepSpirit男装每日TOP10',
  brandKeyword: 'jeepspirit',
  categoryPath: '服饰内衣 / 服装 / 男装',
  rankType: '总榜',
  timeRange: '近7天',
  topN: 10,
  cronExpr: '0 9 * * *',
};
const form = reactive({ ...defaultTask });

function formatTime(val: string) {
  return dayjs(val).format('MM-DD HH:mm:ss');
}

function syncCronFromDailyTime(val: string) {
  if (!val) return;
  const [hh, mm] = val.split(':');
  form.cronExpr = `${Number(mm)} ${Number(hh)} * * *`;
}

function dailyTimeFromCron(expression: string) {
  const match = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(expression.trim());
  if (!match || Number(match[1]) > 59 || Number(match[2]) > 23) return '';
  return `${match[2].padStart(2, '0')}:${match[1].padStart(2, '0')}`;
}

async function loadTasks() {
  loading.value = true;
  try {
    const { data } = await apiClient.get('/tasks');
    tasks.value = data.items || [];
  } finally {
    loading.value = false;
  }
}

function openCreateDialog() {
  editingId.value = null;
  Object.assign(form, defaultTask);
  dailyTime.value = dailyTimeFromCron(form.cronExpr);
  dialogVisible.value = true;
}

function openEditDialog(row: {
  id: number; task_name: string; brand_keyword: string; category_path: string;
  rank_type: string; time_range: string; top_n: number; cron_expr: string;
}) {
  editingId.value = row.id;
  Object.assign(form, {
    taskName: row.task_name, brandKeyword: row.brand_keyword, categoryPath: row.category_path,
    rankType: row.rank_type, timeRange: row.time_range, topN: row.top_n, cronExpr: row.cron_expr,
  });
  dailyTime.value = dailyTimeFromCron(form.cronExpr);
  dialogVisible.value = true;
}

async function saveTask() {
  if (savingTask.value) return;
  savingTask.value = true;
  try {
    if (editingId.value === null) {
      await apiClient.post('/tasks', form);
      ElMessage.success('定时采集任务已创建');
    } else {
      await apiClient.patch(`/tasks/${editingId.value}`, form);
      ElMessage.success('定时采集任务已更新');
    }
    dialogVisible.value = false;
    await loadTasks();
    emit('refresh-overview');
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    savingTask.value = false;
  }
}

async function toggleEnabled(row: any) {
  await apiClient.patch(`/tasks/${row.id}`, { isEnabled: row.is_enabled });
  ElMessage.success(row.is_enabled ? '任务已启用' : '任务已暂停');
  emit('refresh-overview');
}

async function deleteTask(id: number) {
  await apiClient.delete(`/tasks/${id}`);
  ElMessage.success('已删除任务');
  await loadTasks();
  emit('refresh-overview');
}

async function runNow(id: number, mode: 'live' | 'demo') {
  runningId.value = id;
  try {
    const { data } = await apiClient.post(`/tasks/${id}/run`, { mode });
    const r = data.result;
    if (r.status === 'success') {
      ElMessage.success(
        `任务运行完成：抓取 ${r.fetchedCount} 条，新入库 ${r.insertedCount} 条，进同款待审 ${r.reviewCount} 条，跳过重复 ${r.skippedCount} 条`
      );
    } else {
      ElMessage.warning(`任务执行中断：${r.errorMsg}（已写入站内提醒）`);
    }
    await loadTasks();
    emit('refresh-overview');
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    runningId.value = null;
  }
}

async function openLogsDrawer(taskId?: number) {
  const { data } = await apiClient.get('/task-logs', {
    params: taskId ? { taskId } : {},
  });
  logs.value = data.items || [];
  logsDrawer.value = true;
}

onMounted(loadTasks);
</script>
