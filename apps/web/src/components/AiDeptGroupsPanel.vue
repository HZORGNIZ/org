<template>
  <div class="dept-groups">
    <div class="toolbar">
      <div class="muted tip">
        一级 / 二级部门均可各自关联一个钉钉群，供 PBC 催办、部门事项提醒发群使用；会议发起时也会沿用此绑定作默认预填。
      </div>
      <el-button size="small" :loading="loading" @click="load">刷新</el-button>
    </div>

    <div v-loading="loading" class="list">
      <div v-if="!rows.length" class="muted empty">暂无部门</div>
      <div v-for="d in rows" :key="d.id" class="row" :class="{ child: d.level === 2 }">
        <div class="meta">
          <el-tag size="small" :type="d.level === 1 ? 'primary' : 'info'" effect="plain">
            {{ d.level === 1 ? '一级' : '二级' }}
          </el-tag>
          <b class="name">{{ d.name }}</b>
          <span v-if="d.parentName" class="muted">上级：{{ d.parentName }}</span>
        </div>
        <div class="bind">
          <template v-if="d.conversationId">
            <span class="bound">已关联：<b>{{ d.groupName || d.conversationId }}</b></span>
            <el-button size="small" text type="danger" :loading="d.saving" @click="clear(d)">取消关联</el-button>
          </template>
          <div v-else class="resolve">
            <el-input
              v-model="d.input"
              size="small"
              clearable
              placeholder="填写钉钉群名称（需 dws 已在该群）"
              :disabled="d.saving"
            >
              <template #append>
                <el-button :loading="d.saving" :disabled="!(d.input || '').trim()" @click="verify(d)">
                  验证并关联
                </el-button>
              </template>
            </el-input>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { aiMgmtApi, meetingsApi } from '../api';

type DeptRow = {
  id: string;
  name: string;
  parentId?: string | null;
  parentName?: string | null;
  level: number;
  conversationId: string | null;
  groupName: string | null;
  input: string;
  saving: boolean;
};

const loading = ref(false);
const rows = ref<DeptRow[]>([]);

function sortDepts(list: any[]): DeptRow[] {
  const mapped: DeptRow[] = list.map((d) => ({
    id: d.id,
    name: d.name,
    parentId: d.parentId ?? null,
    parentName: d.parentName ?? null,
    level: d.level || (d.parentId ? 2 : 1),
    conversationId: d.conversationId ?? null,
    groupName: d.groupName ?? null,
    input: '',
    saving: false,
  }));
  const roots = mapped.filter((d) => d.level === 1);
  const children = mapped.filter((d) => d.level === 2);
  const out: DeptRow[] = [];
  for (const r of roots) {
    out.push(r);
    out.push(...children.filter((c) => c.parentId === r.id));
  }
  // 无上级在列表中的二级部门（权限裁剪时）
  for (const c of children) {
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

async function load() {
  loading.value = true;
  try {
    const c: any = await meetingsApi.groupConfig();
    rows.value = sortDepts(c?.departments || []);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '部门群加载失败');
  } finally {
    loading.value = false;
  }
}

async function verify(d: DeptRow) {
  const name = (d.input || '').trim();
  if (!name) return;
  d.saving = true;
  try {
    const r: any = await aiMgmtApi.resolveGroup(name);
    await meetingsApi.saveDeptGroup(d.id, { conversationId: r.conversationId, name: r.name });
    d.conversationId = r.conversationId;
    d.groupName = r.name;
    d.input = '';
    ElMessage.success(`「${d.name}」已关联：${r.name}`);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '群校验失败');
  } finally {
    d.saving = false;
  }
}

async function clear(d: DeptRow) {
  d.saving = true;
  try {
    await meetingsApi.saveDeptGroup(d.id, { conversationId: null });
    d.conversationId = null;
    d.groupName = null;
    ElMessage.success(`已取消「${d.name}」关联`);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '取消失败');
  } finally {
    d.saving = false;
  }
}

onMounted(load);
defineExpose({ reload: load });
</script>

<style scoped>
.toolbar {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
  margin-bottom: 12px;
}
.tip {
  font-size: 13px;
  line-height: 1.5;
  max-width: 720px;
}
.list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 16px;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  background: #fff;
}
.row.child {
  margin-left: 18px;
  background: #fafbfc;
}
.meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 180px;
}
.name {
  font-size: 14px;
}
.bind {
  flex: 1;
  min-width: 240px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  justify-content: flex-end;
}
.resolve {
  flex: 1;
  min-width: 220px;
  max-width: 420px;
}
.bound {
  font-size: 13px;
  color: #606266;
}
.empty {
  padding: 16px 0;
}
.muted {
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
</style>
