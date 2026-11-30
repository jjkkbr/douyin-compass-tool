<template>
  <div class="login-wrap">
    <el-card class="login-card" shadow="always">
      <div class="brand-header">
        <div class="logo-badge">罗盘选品</div>
        <h2>抖音电商罗盘 · 团队选品登记平台</h2>
        <p>多人共享选品库 · 主图视觉同款去重 · 定时榜单采集</p>
      </div>

      <el-form :model="form" label-position="top" @submit.prevent="handleLogin">
        <el-form-item label="团队账号">
          <el-input v-model="form.username" placeholder="请输入账号" size="large" />
        </el-form-item>
        <el-form-item label="登录密码">
          <el-input
            v-model="form.password"
            type="password"
            show-password
            placeholder="请输入密码"
            size="large"
            @keyup.enter="handleLogin"
          />
        </el-form-item>
        <el-button
          type="primary"
          size="large"
          style="width: 100%; margin-top: 6px"
          :loading="loading"
          @click="handleLogin"
        >
          登录进入工作台
        </el-button>
      </el-form>

      <div class="quick-accounts">
        <span>快捷填入预置团队角色：</span>
        <el-tag size="small" effect="plain" class="clickable" @click="fill('admin', 'admin123')">
          管理员 (admin)
        </el-tag>
        <el-tag size="small" type="success" effect="plain" class="clickable" @click="fill('buyer_lin', 'buyer123')">
          买手-小林
        </el-tag>
        <el-tag size="small" type="warning" effect="plain" class="clickable" @click="fill('buyer_chen', 'buyer123')">
          买手-阿陈
        </el-tag>
      </div>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { apiClient } from '../api/client';

const router = useRouter();
const loading = ref(false);
const form = reactive({
  username: 'buyer_lin',
  password: 'buyer123',
});

function fill(u: string, p: string) {
  form.username = u;
  form.password = p;
}

async function handleLogin() {
  if (!form.username || !form.password) {
    ElMessage.warning('请输入账号和密码');
    return;
  }
  loading.value = true;
  try {
    const { data } = await apiClient.post('/auth/login', form);
    localStorage.setItem('compass_token', data.token);
    localStorage.setItem('compass_user', JSON.stringify(data.user));
    ElMessage.success(`欢迎回来，${data.user.displayName}`);
    router.push('/compass');
  } catch (err: any) {
    ElMessage.error(err.message);
  } finally {
    loading.value = false;
  }
}
</script>

<style scoped>
.login-wrap {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #0f172a 0%, #1e3a8a 100%);
}
.login-card {
  width: 430px;
  border-radius: 14px;
  padding: 10px 12px;
}
.brand-header {
  text-align: center;
  margin-bottom: 24px;
}
.logo-badge {
  display: inline-block;
  background: #2563eb;
  color: #fff;
  font-weight: 700;
  font-size: 13px;
  padding: 4px 12px;
  border-radius: 999px;
  margin-bottom: 10px;
}
.brand-header h2 {
  margin: 0 0 6px;
  font-size: 20px;
  color: #0f172a;
}
.brand-header p {
  margin: 0;
  font-size: 13px;
  color: #64748b;
}
.quick-accounts {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px dashed #e2e8f0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  font-size: 12px;
  color: #64748b;
}
.clickable {
  cursor: pointer;
}
</style>
