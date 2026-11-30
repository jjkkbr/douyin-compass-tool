<template>
  <el-row :gutter="16">
    <!-- 左栏：同行发货地 -> 归属仓映射规则 -->
    <el-col :span="14">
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
    <el-col :span="10">
      <el-card shadow="never">
        <h3 style="margin: 0 0 4px">团队买手与运营账号管理</h3>
        <div style="font-size: 12px; color: #64748b; margin-bottom: 12px">
          局域网内团队成员使用各自账号登录，审核疑似同款和登记选品时自动记录操作人姓名。
        </div>

        <div style="display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px">
          <div style="display: flex; gap: 8px">
            <el-input v-model="userForm.username" placeholder="登录名(如 buyer_wang)" />
            <el-input v-model="userForm.displayName" placeholder="显示姓名(如 买手-小王)" />
          </div>
          <div style="display: flex; gap: 8px">
            <el-input v-model="userForm.password" placeholder="初始密码" />
            <el-select v-model="userForm.role" style="width: 130px">
              <el-option value="buyer" label="买手" />
              <el-option value="admin" label="管理员" />
            </el-select>
            <el-button type="primary" @click="addUser">添加成员</el-button>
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
        </el-table>
      </el-card>
    </el-col>
  </el-row>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { apiClient } from '../api/client';

const rules = ref<any[]>([]);
const users = ref<any[]>([]);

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
  try {
    await apiClient.post('/team/users', userForm);
    userForm.username = '';
    userForm.displayName = '';
    userForm.password = '';
    ElMessage.success('团队成员已创建');
    await loadAll();
  } catch (err: any) {
    ElMessage.error(err.message);
  }
}

onMounted(loadAll);
</script>
