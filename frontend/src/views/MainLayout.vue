<template>
  <el-container class="layout-root">
    <!-- 顶部全局站内异常提醒横幅 -->
    <el-header height="auto" class="header-container">
      <div v-if="topUnreadAlert" class="global-alert-bar">
        <div class="alert-left">
          <el-icon><WarningFilled /></el-icon>
          <strong>{{ topUnreadAlert.title }}：</strong>
          <span>{{ topUnreadAlert.detail }}</span>
        </div>
        <div class="alert-actions">
          <el-button v-if="topUnreadAlert.alert_type === 'db_fallback'" size="small" type="primary" @click="openDbModal">
            连接诊断与一键修复
          </el-button>
          <el-button size="small" type="warning" plain @click="alertDrawer = true">
            查看全部提醒 ({{ overview.counts.unreadAlerts }})
          </el-button>
          <el-button size="small" text style="color: #fff" @click="dismissAlert(topUnreadAlert.id)">
            标记已读
          </el-button>
        </div>
      </div>

      <div class="navbar">
        <div class="nav-brand">
          <span class="brand-dot"></span>
          <span class="brand-title">抖音电商罗盘 · 选品采集与数据库</span>
        </div>

        <el-menu
          mode="horizontal"
          :default-active="route.path"
          router
          class="nav-menu"
        >
          <el-menu-item index="/compass">
            <el-icon><Search /></el-icon>
            <span>商品榜单检索 & 登记</span>
          </el-menu-item>
          <el-menu-item index="/products">
            <el-icon><Grid /></el-icon>
            <span>团队选品数据库 ({{ overview.counts.totalProducts }})</span>
          </el-menu-item>
          <el-menu-item index="/reviews">
            <el-icon><PictureRounded /></el-icon>
            <span>疑似同款待审</span>
            <el-badge
              v-if="overview.counts.pendingReviews > 0"
              :value="overview.counts.pendingReviews"
              type="danger"
              style="margin-left: 6px"
            />
          </el-menu-item>
          <el-menu-item index="/tasks">
            <el-icon><AlarmClock /></el-icon>
            <span>定时自动采集 ({{ overview.counts.enabledTasks }})</span>
          </el-menu-item>
          <el-menu-item index="/settings">
            <el-icon><Setting /></el-icon>
            <span>归属仓规则 & 团队</span>
          </el-menu-item>
        </el-menu>

        <div class="nav-right">
          <!-- 数据库状态 -->
          <el-tooltip content="查看 wpc 数据库连接诊断" placement="bottom">
            <button class="db-status-trigger" type="button" @click="openDbModal">
              <el-tag :type="remoteDbConnected ? 'success' : 'warning'" effect="light">{{ dbModeLabel }}</el-tag>
            </button>
          </el-tooltip>

          <!-- 抖店登录状态与扫码弹窗入口 -->
          <el-button
            :type="overview.collector.loggedIn ? 'success' : 'danger'"
            size="small"
            @click="openLoginModal"
          >
            <el-icon style="margin-right: 4px"><Monitor /></el-icon>
            {{
              overview.collector.loggedIn
                ? `抖店已连接: ${overview.collector.accountHint || '在线'}`
                : '未登录抖店 · 点击扫码连接'
            }}
          </el-button>

          <!-- 站内提醒中心按钮 -->
          <el-badge :value="overview.counts.unreadAlerts" :hidden="overview.counts.unreadAlerts === 0">
            <el-button circle size="small" @click="openAlertDrawer">
              <el-icon><Bell /></el-icon>
            </el-button>
          </el-badge>

          <!-- 当前登录买手 -->
          <el-dropdown @command="handleUserCmd">
            <span class="user-pill">
              {{ currentUser?.displayName || '买手' }}
              <el-icon><ArrowDown /></el-icon>
            </span>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="refresh">刷新系统状态</el-dropdown-item>
                <el-dropdown-item command="password">修改我的密码</el-dropdown-item>
                <el-dropdown-item divided command="logout">退出登录</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </div>
      <div v-if="collectorQueueText" class="collector-queue" role="status">{{ collectorQueueText }}</div>
    </el-header>

    <el-main class="main-body">
      <router-view
        @refresh-overview="fetchOverview"
        @open-compass-login="openLoginModal"
      />
    </el-main>

    <el-dialog v-model="passwordDialog" title="修改我的密码" width="min(420px, 92vw)" @closed="resetPasswordForm">
      <el-form label-position="top" @submit.prevent="changeMyPassword">
        <el-form-item label="原密码">
          <el-input v-model="passwordForm.currentPassword" type="password" show-password autocomplete="current-password" />
        </el-form-item>
        <el-form-item label="新密码">
          <el-input v-model="passwordForm.newPassword" type="password" show-password autocomplete="new-password" placeholder="8 至 128 位" />
        </el-form-item>
        <el-form-item label="确认新密码">
          <el-input v-model="passwordForm.confirm" type="password" show-password autocomplete="new-password" />
        </el-form-item>
        <el-button @click="passwordDialog = false">取消</el-button>
        <el-button type="primary" native-type="submit" :loading="changingPassword">保存密码</el-button>
      </el-form>
    </el-dialog>

    <!-- 抖店罗盘可视化扫码 / 窗口唤醒 / Cookie 同步弹窗 -->
    <el-dialog
      v-model="loginModalVisible"
      title="连接抖音电商罗盘账号"
      width="820px"
      destroy-on-close
      @closed="stopLoginPolling"
    >
      <div class="login-status-banner" :class="overview.collector.loggedIn ? 'ok' : 'pending'">
        <div>
          <strong>当前抖店状态：</strong>
          <span v-if="overview.collector.loggedIn">
            ✅ 已成功登录抖店罗盘（{{ overview.collector.accountHint || '在线' }}），现在可以直接搜索商品榜单！
          </span>
          <span v-else>
            ⏳ 尚未登录抖店罗盘。请直接扫描下方实时二维码，或点击右侧「前置弹出浏览器窗口」去登录。
          </span>
        </div>
        <div style="display: flex; gap: 8px">
          <el-button size="small" type="primary" @click="focusBrowserWindow">
            前置弹出受控浏览器窗口
          </el-button>
          <el-button
            v-if="overview.collector.loggedIn && isDatabaseAdmin"
            size="small"
            type="danger"
            plain
            @click="handleLogoutCompass"
          >
            退出/切换抖店账号
          </el-button>
        </div>
      </div>

      <el-tabs v-model="loginTab" style="margin-top: 10px">
        <el-tab-pane label="方式一：直接扫码登录（自动刷新过期码 & 支持画面直点）" name="qr">
          <div class="qr-preview-wrap" v-loading="loadingScreenshot">
            <div class="qr-toolbar">
              <span>
                实时画面（可直接鼠标点击下方画面中的按钮，若二维码过期系统也会自动刷新）：
              </span>
              <el-button size="small" type="primary" plain :loading="refreshingQr" @click="handleForceRefreshQr">
                重新获取新二维码
              </el-button>
            </div>
            <div class="screenshot-frame">
              <img
                v-if="loginScreenshot"
                :src="loginScreenshot"
                alt="抖店登录实时画面"
                class="live-shot clickable-shot"
                title="可直接点击画面中的按钮（如刷新二维码、切换登录方式）"
                @click="handleClickOnScreenshot"
              />
              <div v-else class="shot-placeholder">正在启动受控浏览器并加载抖音电商罗盘登录页...</div>
            </div>
            <div class="qr-tip">
              提示：1) 鼠标<strong>直接点击上方画面里的「刷新」按钮</strong>或右上角「重新获取新二维码」均可刷新二维码；
              2) 如需输入账号密码/短信验证码，请点击顶部蓝色<strong>「前置弹出受控浏览器窗口」</strong>直接弹出真实浏览器操作。
            </div>
          </div>
        </el-tab-pane>

        <el-tab-pane label="方式二：免扫码导入已登录浏览器信息（3步完成）" name="cookie">
          <div class="cookie-guide">
            <div class="guide-title">为什么之前没找到 Cookie？因为不能点 <code>zijieapi.com</code> 等统计请求，请按以下 3 步操作（最简单，无需找字段）：</div>
            <ol style="margin: 6px 0 10px; padding-left: 20px">
              <li>切换到你<strong>已经登录好抖音电商罗盘</strong>的浏览器标签页，按键盘 <code>F12</code> 打开开发者工具，点击顶部的 <strong>Network（网络）</strong>；</li>
              <li>在左上角的 <strong>Filter（过滤输入框）</strong> 输入 <code>compass</code>，然后按 <code>F5</code> 刷新一下罗盘网页（此时下方列表全都是罗盘主站请求）；</li>
              <li>在列表中<strong>随便右键点击任意一行</strong> → 依次选择 <strong>Copy（复制）</strong> → <strong>Copy as cURL (bash)</strong>（或 <code>复制为 cURL (bash)</code>），然后直接粘贴到下面框里即可！</li>
            </ol>
          </div>
          <el-input
            v-model="cookieInput"
            type="textarea"
            :rows="5"
            placeholder="直接粘贴刚才「Copy as cURL (bash)」复制出来的整段 curl 'https://compass.jinritemai.com/...' 内容（系统会自动从中提取登录凭证）"
          />
          <div style="margin-top: 12px; text-align: right">
            <el-button type="primary" :loading="importingCookie" @click="handleImportCookie">
              一键解析并同步登录态
            </el-button>
          </div>
        </el-tab-pane>
      </el-tabs>
    </el-dialog>

    <el-dialog
      v-model="dbModalVisible"
      title="远程服务器 wpc 数据库连接诊断与一键同步"
      width="700px"
      class="db-diagnostics-dialog"
      top="8vh"
      :close-on-click-modal="!dbOperationRunning"
      :close-on-press-escape="!dbOperationRunning"
      :show-close="!dbOperationRunning"
    >
      <el-alert :title="dbModeLabel" :type="remoteDbConnected ? 'success' : 'warning'" :closable="false" show-icon />
      <el-alert v-if="dbActionError" class="db-section" title="操作未完成" :description="dbActionError" type="error" :closable="false" show-icon />
      <el-alert v-if="diagnosisError" class="db-section" title="诊断请求失败" :description="diagnosisError" type="error" :closable="false" show-icon />
      <el-skeleton v-if="diagnosingDb && !diagnosis" class="db-section" :rows="3" animated />
      <ol v-if="diagnosis" class="db-steps" :aria-busy="diagnosingDb">
        <li v-for="step in diagnosis.steps" :key="step.key" class="db-step">
          <div class="db-step-head">
            <strong>{{ step.title }}</strong>
            <el-tag size="small" :type="diagStatus[step.status].type">{{ diagStatus[step.status].label }}</el-tag>
          </div>
          <p>{{ step.detail }}</p>
        </li>
      </ol>
      <el-alert v-if="diagnosis?.remediationGuide.length" title="排查建议" type="warning" :closable="false" show-icon>
        <ul class="db-guide">
          <li v-for="item in diagnosis.remediationGuide" :key="item">{{ item }}</li>
        </ul>
      </el-alert>
      <el-alert v-if="!isDatabaseAdmin" class="db-section" title="数据库切换和初始化需要管理员权限" type="info" :closable="false" show-icon />
      <template #footer>
        <div class="db-dialog-actions">
          <el-button :loading="diagnosingDb" :disabled="dbOperationRunning" @click="runDbDiagnosis">重新检测连接</el-button>
          <el-button
            v-if="isDatabaseAdmin && diagnosis?.readyToConnect && !remoteDbConnected"
            :loading="reconnectingDb"
            :disabled="diagnosingDb || provisioningDb"
            @click="runDbAction(false)"
          >重连并同步</el-button>
          <el-button
            v-if="isDatabaseAdmin"
            type="primary"
            :loading="provisioningDb"
            :disabled="diagnosingDb || reconnectingDb || diagnosis?.steps.find(step => step.key === 'ssh_auth')?.status !== 'ok'"
            @click="confirmDbProvision"
          >一键初始化 wpc 数据库并同步本地数据</el-button>
        </div>
      </template>
    </el-dialog>

    <!-- 站内提醒抽屉 -->
    <el-drawer v-model="alertDrawer" title="工具站内提醒（登录态过期 / 定时任务异常）" size="460px">
      <div style="margin-bottom: 12px; display: flex; justify-content: space-between">
        <span style="font-size: 13px; color: #64748b">共 {{ alerts.length }} 条系统通知</span>
        <el-button size="small" type="primary" link @click="readAllAlerts">全部标为已读</el-button>
      </div>
      <el-empty v-if="alerts.length === 0" description="暂无异常提醒" />
      <div v-else class="alert-list">
        <div
          v-for="a in alerts"
          :key="a.id"
          class="alert-card"
          :class="{ unread: !a.is_read, [a.severity]: true }"
        >
          <div class="alert-card-head">
            <el-tag :type="a.severity === 'error' ? 'danger' : 'warning'" size="small">
              {{ a.is_read ? '已读' : '未读' }}
            </el-tag>
            <span class="alert-time">{{ formatTime(a.created_at) }}</span>
          </div>
          <div class="alert-card-title">{{ a.title }}</div>
          <div class="alert-card-detail">{{ a.detail }}</div>
          <div v-if="!a.is_read" style="text-align: right; margin-top: 6px">
            <el-button size="small" link type="primary" @click="dismissAlert(a.id)">
              知道了
            </el-button>
          </div>
        </div>
      </div>
    </el-drawer>
  </el-container>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox, ElNotification } from 'element-plus';
import dayjs from 'dayjs';
import { apiClient } from '../api/client';
import { changingPassword, clearSession, currentUser, saveSession } from '../api/session';
import { collectorQueue, collectorQueueText, refreshCollectorQueue } from '../api/collectorStatus';

const route = useRoute();
const router = useRouter();

const overview = reactive({
  counts: {
    totalProducts: 0,
    pendingReviews: 0,
    enabledTasks: 0,
    unreadAlerts: 0,
  },
  collector: {
    browserOpen: false,
    loggedIn: false,
    accountHint: '',
    requiresManualAction: false,
  },
  database: {
    activeMode: 'local_pglite',
    connected: false,
    remoteTarget: '',
    fallbackReason: '',
  },
});

const alerts = ref<any[]>([]);
const alertDrawer = ref(false);

const diagStatus = {
  ok: { label: '通过', type: 'success' },
  warning: { label: '注意', type: 'warning' },
  error: { label: '失败', type: 'danger' },
  skipped: { label: '未检测', type: 'info' },
} as const;
type DbDiagnosis = {
  readyToConnect: boolean;
  steps: { key: string; title: string; status: keyof typeof diagStatus; detail: string }[];
  remediationGuide: string[];
};
type MigrationCounts = Record<'users' | 'warehouseRules' | 'products' | 'snapshots' | 'reviews' | 'tasks', number>;
const dbModalVisible = ref(false);
const diagnosingDb = ref(false);
const provisioningDb = ref(false);
const reconnectingDb = ref(false);
const diagnosis = ref<DbDiagnosis | null>(null);
const diagnosisError = ref('');
const dbActionError = ref('');
const isDatabaseAdmin = computed(() => currentUser.value?.role === 'admin');
const passwordDialog = ref(false);
const passwordForm = reactive({ currentPassword: '', newPassword: '', confirm: '' });

function resetPasswordForm() {
  Object.assign(passwordForm, { currentPassword: '', newPassword: '', confirm: '' });
}

async function changeMyPassword() {
  if (changingPassword.value) return;
  const { currentPassword, newPassword, confirm } = passwordForm;
  const length = [...newPassword].length;
  if (!currentPassword || length < 8 || length > 128 || newPassword !== confirm) {
    ElMessage.warning('请填写原密码，并确认两次输入的 8 至 128 位新密码一致');
    return;
  }
  changingPassword.value = true;
  try {
    const { data } = await apiClient.post('/auth/change-password', { currentPassword, newPassword });
    saveSession(data.token, data.user);
    passwordDialog.value = false;
    ElMessage.success('密码已更新，其他设备需重新登录');
  } catch (error: any) {
    ElMessage.error(error.message);
  } finally {
    changingPassword.value = false;
  }
}
const dbOperationRunning = computed(() => provisioningDb.value || reconnectingDb.value);
const remoteDbConnected = computed(() => overview.database.connected && overview.database.activeMode.startsWith('remote'));
const dbModeLabel = computed(() => {
  if (remoteDbConnected.value) return overview.database.activeMode === 'remote_ssh_pg' ? 'wpc远程库已连接' : '远程库（直连）已连接';
  return overview.database.connected ? '本地暂存库运行中' : '数据库未连接';
});

// 登录连接弹窗状态
const loginModalVisible = ref(false);
const loginTab = ref('qr');
const loginScreenshot = ref('');
const loadingScreenshot = ref(false);
const refreshingQr = ref(false);
const cookieInput = ref('');
const importingCookie = ref(false);

let pollTimer: number | null = null;
let qrPollTimer: number | null = null;
let queuePollTimer: number | null = null;
let screenshotInFlight = false;

const topUnreadAlert = computed(() => alerts.value.find((a) => !a.is_read) || null);

function formatTime(val: string) {
  return dayjs(val).format('MM-DD HH:mm:ss');
}

async function fetchOverview() {
  try {
    const [ovRes, alertRes] = await Promise.all([
      apiClient.get('/system/overview'),
      apiClient.get('/alerts'),
    ]);
    Object.assign(overview.counts, ovRes.data.counts);
    Object.assign(overview.collector, ovRes.data.collector);
    Object.assign(overview.database, { fallbackReason: '' }, ovRes.data.database);
    alerts.value = alertRes.data.items || [];
  } catch {
    // Ignore transient polling errors
  }
}

async function refreshLoginScreenshot() {
  if (screenshotInFlight || collectorQueue.value?.busy || collectorQueue.value?.pendingCount) return;
  screenshotInFlight = true;
  try {
    const { data } = await apiClient.get('/collector/login-screenshot');
    const wasLoggedOut = !overview.collector.loggedIn;
    Object.assign(overview.collector, data.status);
    loginScreenshot.value = data.screenshotDataUrl;

    if (wasLoggedOut && data.status.loggedIn) {
      ElMessage.success(`扫码登录成功！已连接抖店罗盘 (${data.status.accountHint || '在线'})`);
      stopLoginPolling();
      loginModalVisible.value = false;
      await fetchOverview();
    }
  } catch {
    // Ignore transient screenshot errors while navigating
  } finally {
    screenshotInFlight = false;
  }
}

async function openLoginModal() {
  loginModalVisible.value = true;
  loadingScreenshot.value = true;
  try {
    await apiClient.post('/collector/open-login', { bringToFront: false });
    await refreshLoginScreenshot();
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    loadingScreenshot.value = false;
  }

  stopLoginPolling();
  qrPollTimer = window.setInterval(() => {
    if (loginModalVisible.value && loginTab.value === 'qr') {
      refreshLoginScreenshot();
    }
  }, 2500);
}

function stopLoginPolling() {
  if (qrPollTimer) {
    clearInterval(qrPollTimer);
    qrPollTimer = null;
  }
}

async function handleForceRefreshQr() {
  refreshingQr.value = true;
  try {
    const { data } = await apiClient.post('/collector/refresh-qr');
    Object.assign(overview.collector, data.status);
    loginScreenshot.value = data.screenshotDataUrl;
    ElMessage.success('已为您刷新获取最新二维码');
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    refreshingQr.value = false;
  }
}

async function handleClickOnScreenshot(ev: MouseEvent) {
  const img = ev.currentTarget as HTMLImageElement;
  if (!img) return;
  const rect = img.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const xRatio = (ev.clientX - rect.left) / rect.width;
  const yRatio = (ev.clientY - rect.top) / rect.height;

  try {
    const { data } = await apiClient.post('/collector/click-page', { xRatio, yRatio });
    Object.assign(overview.collector, data.status);
    loginScreenshot.value = data.screenshotDataUrl;
  } catch {
    // Ignore
  }
}

async function focusBrowserWindow() {
  try {
    const { data } = await apiClient.post('/collector/focus-window');
    Object.assign(overview.collector, data.status);
    ElMessage.success('已将受控浏览器窗口弹出到屏幕最前方！');
  } catch (err: any) {
    ElMessage.error(err.message);
  }
}

async function handleImportCookie() {
  if (!cookieInput.value.trim()) {
    ElMessage.warning('请先粘贴 Cookie 字符串');
    return;
  }
  importingCookie.value = true;
  try {
    const { data } = await apiClient.post('/collector/import-cookies', {
      cookies: cookieInput.value,
    });
    Object.assign(overview.collector, data.status);
    if (data.status.loggedIn) {
      ElMessage.success(`Cookie 导入成功！已连接抖店 (${data.status.accountHint || '在线'})`);
      cookieInput.value = '';
      loginModalVisible.value = false;
      await fetchOverview();
    } else {
      ElMessage.warning('导入后页面仍处于未登录状态，请确认复制的是已登录 compass.jinritemai.com 请求中的完整 Cookie，或改用扫码登录');
    }
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    importingCookie.value = false;
  }
}

async function handleLogoutCompass() {
  if (!isDatabaseAdmin.value) return;
  await apiClient.post('/collector/logout');
  overview.collector.loggedIn = false;
  overview.collector.accountHint = '';
  ElMessage.success('已清除抖店登录态，可重新扫码切换账号');
  await refreshLoginScreenshot();
}

function openDbModal() {
  dbModalVisible.value = true;
  if (!dbOperationRunning.value) dbActionError.value = '';
  void runDbDiagnosis();
}

async function runDbDiagnosis() {
  if (diagnosingDb.value || dbOperationRunning.value) return;
  diagnosingDb.value = true;
  diagnosisError.value = '';
  try {
    const { data } = await apiClient.get('/system/db/diagnose');
    diagnosis.value = data.diagnosis;
    Object.assign(overview.database, { fallbackReason: '' }, data.database);
  } catch (error: any) {
    diagnosis.value = null;
    diagnosisError.value = error.message;
  } finally {
    diagnosingDb.value = false;
  }
}

async function confirmDbProvision() {
  try {
    await ElMessageBox.confirm('初始化可能安装软件并重启 wpc 的 PostgreSQL 服务，现有连接会暂时中断。继续吗？', '确认初始化并同步', {
      type: 'warning', confirmButtonText: '开始初始化', cancelButtonText: '取消',
    });
  } catch {
    return;
  }
  await runDbAction(true);
}

async function runDbAction(provision: boolean) {
  if (dbOperationRunning.value || diagnosingDb.value) return;
  const loading = provision ? provisioningDb : reconnectingDb;
  loading.value = true;
  dbActionError.value = '';
  try {
    const { data } = provision
      ? await apiClient.post('/system/db/provision-and-sync', undefined, { timeout: 420000 })
      : await apiClient.post('/system/db/reconnect', { sync: true });
    const result = provision ? data.result : data;
    Object.assign(overview.database, { fallbackReason: '' }, result.database);
    const counts: MigrationCounts = result.migratedCounts;
    ElNotification.success({
      title: '远程数据库同步完成',
      message: '账号 ' + counts.users + '、归属仓规则 ' + counts.warehouseRules + '、商品 ' + counts.products
        + '、榜单快照 ' + counts.snapshots + '、待审记录 ' + counts.reviews + '、定时任务 ' + counts.tasks,
    });
  } catch (error: any) {
    dbActionError.value = error.message;
  } finally {
    loading.value = false;
    await Promise.all([fetchOverview(), runDbDiagnosis()]);
  }
}

function openAlertDrawer() {
  alertDrawer.value = true;
  fetchOverview();
}

async function dismissAlert(id: number) {
  await apiClient.post(`/alerts/${id}/read`);
  await fetchOverview();
}

async function readAllAlerts() {
  await apiClient.post('/alerts/read-all');
  await fetchOverview();
}

function handleUserCmd(cmd: string) {
  if (cmd === 'logout') {
    clearSession();
    router.push('/login');
  } else if (cmd === 'password') {
    passwordDialog.value = true;
  } else if (cmd === 'refresh') {
    fetchOverview();
    ElMessage.success('状态已刷新');
  }
}

onMounted(() => {
  fetchOverview();
  void refreshCollectorQueue();
  queuePollTimer = window.setInterval(refreshCollectorQueue, 2500);
  pollTimer = window.setInterval(fetchOverview, 12000);
});

onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer);
  if (queuePollTimer) clearInterval(queuePollTimer);
  stopLoginPolling();
});
</script>

<style scoped>
.layout-root {
  min-height: 100vh;
}
.collector-queue {
  padding: 5px 20px;
  color: #6b4900;
  background: #fdf6e7;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.header-container {
  padding: 0;
  background: #fff;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.06);
  position: sticky;
  top: 0;
  z-index: 100;
}
.global-alert-bar {
  background: linear-gradient(90deg, #dc2626, #ea580c);
  color: #fff;
  padding: 7px 20px;
  font-size: 13px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.alert-left {
  display: flex;
  align-items: center;
  gap: 6px;
}
.alert-actions,
.db-dialog-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
}
.alert-actions :deep(.el-button),
.db-dialog-actions :deep(.el-button) {
  margin-left: 0;
}
.db-status-trigger {
  appearance: none;
  border: 0;
  padding: 0;
  background: transparent;
  cursor: pointer;
}
.db-section,
.db-steps {
  margin-top: 16px;
}
.db-steps {
  list-style: none;
  margin-bottom: 16px;
  padding: 0;
}
.db-step {
  padding: 11px 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
  overflow-wrap: anywhere;
}
.db-step-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.db-step p {
  margin: 5px 0 0;
  line-height: 1.55;
}
.db-guide {
  margin: 6px 0 0;
  padding-inline-start: 18px;
  overflow-wrap: anywhere;
}
.db-dialog-actions :deep(.el-button) {
  max-width: 100%;
  height: auto;
  min-height: 32px;
  white-space: normal;
  line-height: 1.4;
}
:global(.el-dialog.db-diagnostics-dialog) {
  max-width: calc(100vw - 24px);
}
@media (max-width: 700px) {
  .global-alert-bar,
  .alert-left {
    flex-wrap: wrap;
  }
  .alert-actions,
  .db-dialog-actions {
    justify-content: flex-start;
  }
}
.navbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 20px;
  height: 58px;
}
.nav-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 16px;
  color: #0f172a;
  white-space: nowrap;
}
.brand-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #2563eb;
}
.nav-menu {
  border-bottom: none !important;
  flex: 1;
  min-width: 0;
  margin: 0 16px;
}
.nav-right {
  display: flex;
  align-items: center;
  gap: 12px;
}
.user-pill {
  cursor: pointer;
  font-size: 13px;
  color: #334155;
  display: flex;
  align-items: center;
  gap: 4px;
}
.main-body {
  padding: 18px 22px;
  max-width: 1680px;
  width: 100%;
  margin: 0 auto;
}
@media (max-width: 1650px) {
  .navbar {
    height: auto;
    min-height: 58px;
    padding-top: 10px;
    flex-wrap: wrap;
    gap: 8px 12px;
  }
  .nav-menu {
    order: 3;
    flex-basis: 100%;
    margin: 0;
    --el-menu-horizontal-height: 44px;
  }
  .nav-right {
    margin-left: auto;
    flex-wrap: wrap;
  }
}
.login-status-banner {
  padding: 10px 14px;
  border-radius: 8px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  font-size: 13px;
}
.login-status-banner.pending {
  background: #fffbeb;
  border: 1px solid #fde68a;
  color: #92400e;
}
.login-status-banner.ok {
  background: #f0fdf4;
  border: 1px solid #bbf7d0;
  color: #166534;
}
.qr-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  color: #64748b;
  margin-bottom: 8px;
}
.screenshot-frame {
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  overflow: hidden;
  background: #0f172a;
  min-height: 360px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.live-shot {
  width: 100%;
  height: auto;
  display: block;
}
.clickable-shot {
  cursor: pointer;
}
.cookie-guide {
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 10px 14px;
  font-size: 13px;
  color: #334155;
  line-height: 1.65;
  margin-bottom: 10px;
}
.guide-title {
  font-weight: 600;
  color: #0f172a;
}
.shot-placeholder {
  color: #cbd5e1;
  font-size: 13px;
  padding: 40px;
}
.qr-tip {
  margin-top: 8px;
  font-size: 12px;
  color: #64748b;
}
.alert-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.alert-card {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 12px;
  background: #f8fafc;
}
.alert-card.unread {
  background: #fffbeb;
  border-color: #fde68a;
}
.alert-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
}
.alert-time {
  font-size: 12px;
  color: #94a3b8;
}
.alert-card-title {
  font-weight: 600;
  font-size: 14px;
  margin-bottom: 4px;
}
.alert-card-detail {
  font-size: 12px;
  color: #475569;
  line-height: 1.5;
}
</style>
