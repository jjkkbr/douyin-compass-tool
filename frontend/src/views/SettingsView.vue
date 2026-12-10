<template>
  <el-row :gutter="16">
    <!-- 左栏：同行发货地 -> 归属仓映射规则 -->
    <el-col :xs="24" :xl="12" class="settings-panel">
      <el-card shadow="never">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px">
          <div>
            <h3 style="margin: 0 0 4px">同行发货地 → 归属仓 自动映射规则</h3>
            <span style="font-size: 12px; color: #64748b">
              入库时只要「同行发货地」包含以下关键词，系统自动推导并填写对应的「发货仓/归属仓」。
            </span>
          </div>
          <el-button size="small" type="success" plain @click="reapplyRules">
            按当前规则刷新全库归属仓
          </el-button>
        </div>

        <div style="display: flex; gap: 8px; margin-bottom: 12px">
          <el-input v-model="ruleForm.originKeyword" placeholder="发货地关键词（如：泉州、潮汕）" />
          <el-input v-model="ruleForm.warehouseName" placeholder="推导归属仓（如：泉州仓）" />
          <el-input-number v-model="ruleForm.priority" :min="1" :max="999" placeholder="优先级" />
          <el-button type="primary" @click="addRule">新增/更新规则</el-button>
        </div>

        <el-table :data="rules" border stripe size="small" max-height="480">
          <el-table-column prop="priority" label="匹配优先级" width="95" align="center" />
          <el-table-column prop="origin_keyword" label="同行发货地包含关键词" />
          <el-table-column prop="warehouse_name" label="自动推导归属仓">
            <template #default="{ row }">
              <el-tag type="primary" effect="plain">{{ row.warehouse_name }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="操作" width="80" align="center">
            <template #default="{ row }">
              <el-button size="small" type="danger" link @click="removeRule(row.id)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
      </el-card>
    </el-col>

    <!-- 右栏：团队多人账号管理 -->
    <el-col :xs="24" :xl="12" class="settings-panel">
      <el-card shadow="never">
        <h3 style="margin: 0 0 4px">团队买手与运营账号管理</h3>
        <div style="font-size: 12px; color: #64748b; margin-bottom: 12px">
          局域网内团队成员使用各自账号登录，审核疑似同款和登记选品时自动记录操作人姓名。
        </div>

        <div v-if="isAdmin" style="display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px">
          <div style="display: flex; gap: 8px">
            <el-input v-model="userForm.username" placeholder="登录名(如 buyer_wang)" />
            <el-input v-model="userForm.displayName" placeholder="显示姓名(如 买手-小王)" />
          </div>
          <div style="display: flex; gap: 8px">
            <el-input v-model="userForm.password" placeholder="初始密码（8 至 128 位）" type="password" show-password autocomplete="new-password" />
            <el-select v-model="userForm.role" style="width: 130px">
              <el-option value="buyer" label="买手" />
              <el-option value="admin" label="管理员" />
            </el-select>
            <el-button type="primary" :loading="addingUser" @click="addUser">添加成员</el-button>
          </div>
        </div>

        <el-table :data="users" border stripe size="small">
          <el-table-column prop="username" label="登录账号" />
          <el-table-column prop="display_name" label="成员姓名" />
          <el-table-column prop="role" label="角色" width="90" align="center">
            <template #default="{ row }">
              <el-tag :type="row.role === 'admin' ? 'danger' : 'info'" size="small">
                {{ row.role === 'admin' ? '管理员' : '买手' }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column label="状态" width="90" align="center">
            <template #default="{ row }">
              <el-tag :type="row.is_active ? 'success' : 'info'" size="small">{{ row.is_active ? '正常' : '已停用' }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column v-if="isAdmin" label="管理" width="215" align="center">
            <template #default="{ row }">
              <div class="member-actions">
                <el-button size="small" link type="primary" :disabled="row.id === currentUser?.id || memberBusy" @click="resetTarget = row">重置密码</el-button>
                <el-switch :model-value="row.is_active" :disabled="row.id === currentUser?.id || memberBusy"
                  :aria-label="row.is_active ? '停用成员' : '启用成员'" @change="updateMemberStatus(row, $event === true)" />
                <el-button size="small" link type="danger" :disabled="row.id === currentUser?.id || memberBusy" @click="deleteMember(row)">删除</el-button>
              </div>
            </template>
          </el-table-column>
        </el-table>
      </el-card>
    </el-col>
    <el-col :span="24" class="settings-panel">
      <el-card shadow="never" v-loading="loadingThreshold">
        <div class="threshold-heading">
          <h3>视觉同款检测阈值</h3>
          <strong v-if="threshold !== null">{{ threshold }}%</strong>
          <span v-else>暂不可用</span>
        </div>
        <div v-if="isAdmin && threshold !== null" class="threshold-form">
          <el-slider v-model="threshold" :min="minThreshold" :max="maxThreshold" :step="1"
            aria-label="视觉同款检测阈值" :disabled="savingThreshold" />
          <div class="threshold-labels"><span>{{ minThreshold }}% 宽松</span><span>{{ maxThreshold }}% 精准</span></div>
          <el-button type="primary" :loading="savingThreshold" :disabled="threshold === savedThreshold" @click="saveThreshold">
            保存阈值
          </el-button>
        </div>
      </el-card>
    </el-col>
    <el-col v-if="isAdmin" :span="24" class="settings-panel">
      <el-card shadow="never" class="backup-panel">
        <div class="backup-heading">
          <h3>数据备份与容灾</h3>
          <div class="backup-actions">
            <el-button :icon="Refresh" :loading="backupLoading" @click="loadBackups" aria-label="刷新备份状态" title="刷新备份状态" />
            <el-button type="primary" :loading="runningBackup" :disabled="backup?.running" @click="runBackup">立即备份</el-button>
            <el-button :icon="Download" :disabled="!backup?.files.length" :loading="downloadingBackup" @click="downloadBackup">下载最新备份</el-button>
          </div>
        </div>
        <dl v-if="backup" class="backup-summary">
          <div><dt>自动备份</dt><dd>{{ scheduleLabel }}</dd></div>
          <div><dt>最近本地备份</dt><dd>{{ backup.files[0] ? `${formatTime(backup.files[0].modifiedAt)} · ${formatSize(backup.files[0].size)}` : '暂无' }}</dd></div>
          <div><dt>wpc 异地同步</dt><dd>{{ remoteLabel }}</dd></div>
        </dl>
        <el-alert v-if="backupError || backup?.lastRun?.error || backup?.lastRun?.warning" type="warning" :closable="false"
          :title="backupError || backup?.lastRun?.error || backup?.lastRun?.warning" class="backup-notice" />
        <el-table :data="backup?.files || []" size="small" empty-text="暂无本地备份" max-height="320">
          <el-table-column prop="filename" label="本地备份文件 (.tar.gz)" min-width="260" />
          <el-table-column label="备份时间" width="170"><template #default="{ row }">{{ formatTime(row.modifiedAt) }}</template></el-table-column>
          <el-table-column label="大小" width="100"><template #default="{ row }">{{ formatSize(row.size) }}</template></el-table-column>
        </el-table>
      </el-card>
    </el-col>
  </el-row>

  <el-dialog v-if="isAdmin" :model-value="Boolean(resetTarget)" :title="`重置密码 · ${resetTarget?.username || ''}`"
    width="min(420px, 92vw)" @close="resetTarget = null" @closed="resetPassword = ''">
    <el-form label-position="top" @submit.prevent="submitReset">
      <el-form-item label="新密码">
        <el-input v-model="resetPassword" type="password" show-password autocomplete="new-password" placeholder="8 至 128 位" />
      </el-form-item>
      <el-button @click="resetTarget = null">取消</el-button>
      <el-button type="primary" native-type="submit" :loading="memberBusy">重置密码</el-button>
    </el-form>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Download, Refresh } from '@element-plus/icons-vue';
import dayjs from 'dayjs';
import { apiClient } from '../api/client';
import { currentUser } from '../api/session';

interface Member {
  id: number;
  username: string;
  display_name: string;
  role: string;
  is_active: boolean;
}

interface BackupStatus {
  running: boolean;
  schedule: { enabled: boolean; active: boolean; cronExpression: string; timeZone: string; uploadToWpc: boolean };
  files: { filename: string; modifiedAt: string; size: number }[];
  lastRun: { remoteStatus: 'uploaded' | 'failed' | 'skipped'; remoteMessage?: string; error?: string; warning?: string } | null;
}

const rules = ref<any[]>([]);
const threshold = ref<number | null>(null);
const savedThreshold = ref<number | null>(null);
const minThreshold = ref(75);
const maxThreshold = ref(95);
const loadingThreshold = ref(false);
const savingThreshold = ref(false);

async function loadThreshold() {
  loadingThreshold.value = true;
  try {
    const { data } = await apiClient.get('/system/settings');
    threshold.value = savedThreshold.value = data.similarityThreshold;
    minThreshold.value = data.minSimilarityThreshold;
    maxThreshold.value = data.maxSimilarityThreshold;
  } catch (error: any) {
    ElMessage.error(error.message);
  } finally {
    loadingThreshold.value = false;
  }
}

async function saveThreshold() {
  savingThreshold.value = true;
  try {
    const { data } = await apiClient.patch('/system/settings', { similarityThreshold: threshold.value });
    threshold.value = savedThreshold.value = data.similarityThreshold;
    ElMessage.success('已保存同款检测阈值');
  } catch (error: any) {
    ElMessage.error(error.message);
  } finally {
    savingThreshold.value = false;
  }
}

onMounted(loadThreshold);
const users = ref<Member[]>([]);
const isAdmin = computed(() => currentUser.value?.role === 'admin');
const addingUser = ref(false);
const memberBusy = ref(false);
const resetTarget = ref<Member | null>(null);
const resetPassword = ref('');
const backup = ref<BackupStatus>();
const backupError = ref('');
const backupLoading = ref(false);
const runningBackup = ref(false);
const downloadingBackup = ref(false);

const scheduleLabel = computed(() => {
  const schedule = backup.value!.schedule;
  if (!schedule.enabled) return '已关闭';
  if (!schedule.active) return '未启动';
  const time = schedule.cronExpression === '30 3 * * *' ? '每天 03:30' : schedule.cronExpression;
  return `${time} (${schedule.timeZone})`;
});

const remoteLabel = computed(() => {
  const status = backup.value;
  if (!status?.schedule.uploadToWpc) return '已关闭';
  if (status.lastRun?.error) return '本次未生成备份';
  if (status.lastRun?.remoteStatus === 'uploaded') return '同步成功';
  return status.lastRun?.remoteMessage || '暂无同步结果';
});

function formatTime(time: string) {
  return dayjs(time).format('YYYY-MM-DD HH:mm:ss');
}

function formatSize(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

const ruleForm = reactive({
  originKeyword: '',
  warehouseName: '',
  priority: 50,
});

const userForm = reactive({
  username: '',
  displayName: '',
  password: '',
  role: 'buyer',
});

async function loadAll() {
  const [rRes, uRes] = await Promise.all([
    apiClient.get('/warehouse-rules'),
    apiClient.get('/team/users'),
  ]);
  rules.value = rRes.data.items || [];
  users.value = uRes.data.items || [];
}

async function addRule() {
  try {
    await apiClient.post('/warehouse-rules', ruleForm);
    ruleForm.originKeyword = '';
    ruleForm.warehouseName = '';
    ElMessage.success('归属仓映射规则已保存');
    await loadAll();
  } catch (err: any) {
    ElMessage.error(err.message);
  }
}

async function removeRule(id: number) {
  await apiClient.delete(`/warehouse-rules/${id}`);
  ElMessage.success('规则已删除');
  await loadAll();
}

async function reapplyRules() {
  const { data } = await apiClient.post('/warehouse-rules/reapply');
  ElMessage.success(`已根据最新规则更新 ${data.updatedCount} 条选品的归属仓`);
}

async function addUser() {
  if (!isAdmin.value || addingUser.value) return;
  addingUser.value = true;
  try {
    await apiClient.post('/team/users', userForm);
    userForm.username = '';
    userForm.displayName = '';
    userForm.password = '';
    ElMessage.success('团队成员已创建');
    await loadAll();
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    addingUser.value = false;
  }
}

async function manageMember(action: () => Promise<unknown>, message: string) {
  if (!isAdmin.value || memberBusy.value) return;
  memberBusy.value = true;
  try {
    await action();
    ElMessage.success(message);
    const { data } = await apiClient.get('/team/users');
    users.value = data.items;
  } catch (error: any) {
    ElMessage.error(error.message);
  } finally {
    memberBusy.value = false;
  }
}

async function submitReset() {
  const target = resetTarget.value;
  const length = [...resetPassword.value].length;
  if (!target || target.id === currentUser.value?.id) return;
  if (length < 8 || length > 128) {
    ElMessage.warning('请输入 8 至 128 位的新密码');
    return;
  }
  await manageMember(async () => {
    await apiClient.patch(`/team/users/${target.id}/password`, { newPassword: resetPassword.value });
    resetTarget.value = null;
  }, '密码已重置，成员需重新登录');
}

async function updateMemberStatus(row: Member, isActive: boolean) {
  if (row.id === currentUser.value?.id) return;
  await manageMember(() => apiClient.patch(`/team/users/${row.id}/status`, { isActive }), isActive ? '成员已启用' : '成员已停用');
}

async function deleteMember(row: Member) {
  if (row.id === currentUser.value?.id) return;
  try {
    await ElMessageBox.confirm(`确定删除成员 ${row.username}？`, '删除成员', { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' });
  } catch {
    return;
  }
  await manageMember(() => apiClient.delete(`/team/users/${row.id}`), '成员已删除');
}

async function loadBackups() {
  if (!isAdmin.value || backupLoading.value) return;
  backupLoading.value = true;
  backupError.value = '';
  try {
    const { data } = await apiClient.get<BackupStatus>('/system/backup/status');
    backup.value = data;
  } catch (error: any) {
    backupError.value = error.message;
  } finally {
    backupLoading.value = false;
  }
}

async function runBackup() {
  if (!isAdmin.value || runningBackup.value) return;
  runningBackup.value = true;
  try {
    const { data } = await apiClient.post('/system/backup/run', undefined, { timeout: 660000 });
    if (data.result.remoteStatus === 'failed') ElMessage.warning(data.result.remoteMessage);
    else ElMessage.success('本地备份已生成');
  } catch (error: any) {
    ElMessage.error(error.message);
  } finally {
    runningBackup.value = false;
    await loadBackups();
  }
}

async function downloadBackup() {
  if (!isAdmin.value || downloadingBackup.value) return;
  downloadingBackup.value = true;
  try {
    const response = await apiClient.get<Blob>('/system/backup/download', { responseType: 'blob' });
    const filename = /filename="?(compass-backup-[\w-]+\.tar\.gz)"?/i.exec(response.headers['content-disposition'] || '')?.[1];
    const url = URL.createObjectURL(response.data);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename || 'compass-backup.tar.gz';
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error: any) {
    ElMessage.error(error.message);
  } finally {
    downloadingBackup.value = false;
  }
}

onMounted(() => {
  void loadAll().catch((error: Error) => ElMessage.error(error.message));
  void loadBackups();
});
</script>

<style scoped>
.settings-panel { margin-bottom: 16px; }
.threshold-heading, .threshold-labels { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.threshold-heading h3 { margin: 0; }
.threshold-form { max-width: 420px; margin-top: 10px; }
.threshold-form :deep(.el-slider) { padding-inline: 8px; }
.threshold-labels { font-size: 12px; color: #64748b; margin-bottom: 12px; }
.member-actions { display: flex; align-items: center; justify-content: space-evenly; gap: 6px; }
.backup-panel { border-radius: 8px; }
.backup-heading, .backup-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.backup-heading { justify-content: space-between; }
.backup-heading h3 { margin: 0; }
.backup-actions :deep(.el-button) { margin-left: 0; }
.backup-summary { display: flex; flex-wrap: wrap; gap: 14px 32px; margin: 16px 0; font-size: 13px; }
.backup-summary dt { color: #64748b; }
.backup-summary dd { margin: 4px 0 0; overflow-wrap: anywhere; }
.backup-notice { margin: 10px 0; }
</style>
