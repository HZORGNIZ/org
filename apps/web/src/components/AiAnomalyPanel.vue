<template>
  <div v-loading="loading" class="anomaly-panel">
    <div class="hd">
      <div>
        <b>{{ mode === 'me' ? '我的异常' : '项目异常' }}</b>
        <span class="muted">规则扫描 · {{ data?.today || '—' }}</span>
      </div>
      <el-button size="small" :loading="loading" @click="load">刷新</el-button>
    </div>

    <div v-if="!loading && !badgeCount" class="empty muted">当前未检测到异常</div>

    <div v-else-if="data" class="body">
      <div class="stats">
        <div class="stat" :class="data.severity">
          <b>{{ badgeCount }}</b>
          <span>异常项</span>
        </div>
        <div v-if="mode === 'project' && data.schedule" class="stat">
          <b>{{ data.schedule.issues?.length || 0 }}</b>
          <span>排期</span>
        </div>
        <div v-if="mode === 'project' && data.tasks" class="stat">
          <b>{{ data.tasks.overdueCount || 0 }}</b>
          <span>逾期任务</span>
        </div>
        <div v-if="mode === 'me' && data.tasks" class="stat">
          <b>{{ data.tasks.overdueCount || 0 }}</b>
          <span>我的逾期</span>
        </div>
      </div>

      <!-- 分区：扁平 items -->
      <div v-for="g in groups" :key="g.key" class="sec">
        <div class="sec-title">{{ g.label }}</div>
        <div
          v-for="(it, i) in g.items"
          :key="g.key + i"
          class="row"
          :class="it.severity"
          @click="onItem(it)"
        >
          <el-tag size="small" :type="it.severity === 'high' ? 'danger' : 'warning'" effect="plain">
            {{ catLabel(it.category) }}
          </el-tag>
          <span class="msg">{{ it.message }}</span>
          <span v-if="it.tabHint || it.projectId" class="go muted">去处理 →</span>
        </div>
      </div>

      <!-- 项目：逾期任务明细 -->
      <div v-if="mode === 'project' && data.tasks?.overdueItems?.length" class="sec">
        <div class="sec-title">逾期任务明细</div>
        <div v-for="t in data.tasks.overdueItems" :key="t.id" class="row medium" @click="emit('goto-tab', 'tasks')">
          <span class="msg">{{ t.title }}</span>
          <span class="muted">{{ t.assigneeName || '未指派' }} · 截止 {{ t.dueDate || '—' }}</span>
        </div>
      </div>

      <!-- 个人：相关异常项目 -->
      <div v-if="mode === 'me' && data.projects?.length" class="sec">
        <div class="sec-title">相关项目</div>
        <div
          v-for="p in data.projects"
          :key="p.projectId"
          class="row"
          :class="p.severity"
          @click="goProject(p.projectId)"
        >
          <el-tag v-if="p.isOwner" size="small" type="info" effect="plain">负责</el-tag>
          <b class="pname">{{ p.name }}</b>
          <span class="msg muted">{{ (p.topIssues || []).join('；') }}</span>
          <span class="go muted">查看 →</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { projectsApi } from '../api';

const props = defineProps<{
  mode: 'project' | 'me';
  projectId?: string;
}>();

const emit = defineEmits<{
  (e: 'counts', payload: { total: number; severity: string }): void;
  (e: 'goto-tab', tab: string): void;
}>();

const router = useRouter();
const loading = ref(false);
const data = ref<any>(null);

const badgeCount = computed(() => Number(data.value?.badgeCount || data.value?.items?.length || 0));

const groups = computed(() => {
  const items: any[] = data.value?.items || [];
  const order = [
    { key: 'schedule', label: '排期异常' },
    { key: 'task', label: '任务异常' },
    { key: 'report', label: '日报 / 周报' },
    { key: 'pbc', label: 'PBC' },
    { key: 'project', label: '相关项目' },
  ];
  return order
    .map((o) => ({ ...o, items: items.filter((x) => x.category === o.key) }))
    .filter((g) => g.items.length);
});

function catLabel(c: string) {
  return (
    ({ schedule: '排期', task: '任务', report: '报告', pbc: 'PBC', project: '项目' } as any)[c] || c
  );
}

function onItem(it: any) {
  if (props.mode === 'project' && it.tabHint) {
    emit('goto-tab', it.tabHint);
    return;
  }
  if (props.mode === 'me') {
    if (it.projectId) return goProject(it.projectId);
    if (it.tabHint && it.tabHint !== 'anomaly') {
      router.push({ path: '/reports', query: { tab: it.tabHint } });
    }
  }
}

function goProject(id: string) {
  router.push({ path: `/projects/${id}`, query: { tab: 'anomaly' } });
}

async function load() {
  loading.value = true;
  try {
    data.value =
      props.mode === 'project' && props.projectId
        ? await projectsApi.aiAnomalies(props.projectId)
        : await projectsApi.myAiAnomalies();
    emit('counts', {
      total: badgeCount.value,
      severity: data.value?.severity || 'ok',
    });
  } catch {
    data.value = null;
    emit('counts', { total: 0, severity: 'ok' });
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.projectId,
  () => {
    if (props.mode === 'project') load();
  },
);

onMounted(load);
defineExpose({ reload: load, badgeCount });
</script>

<style scoped>
.anomaly-panel { min-height: 120px; }
.hd { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 12px; }
.hd .muted { margin-left: 8px; font-size: 12px; }
.stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(100px, 1fr)); gap: 8px; margin-bottom: 14px; }
.stat { padding: 10px 12px; border-radius: 8px; background: #f5f7fa; display: flex; flex-direction: column; gap: 2px; }
.stat b { font-size: 20px; }
.stat span { font-size: 12px; color: var(--el-text-color-secondary); }
.stat.high { background: #fff1f0; }
.stat.medium { background: #fff7e6; }
.stat.ok { background: #f0f9eb; }
.sec { margin-bottom: 14px; }
.sec-title { font-weight: 600; margin-bottom: 8px; font-size: 13px; }
.row {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  padding: 10px 12px; border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px; margin-bottom: 6px; cursor: pointer; background: #fff;
}
.row:hover { border-color: var(--el-color-primary-light-5); }
.row.high { border-left: 3px solid var(--el-color-danger); }
.row.medium { border-left: 3px solid var(--el-color-warning); }
.msg { flex: 1; min-width: 160px; font-size: 13px; line-height: 1.4; }
.pname { font-size: 13px; }
.go { font-size: 12px; }
.empty { padding: 28px 0; text-align: center; }
.muted { color: var(--el-text-color-secondary); }
</style>
