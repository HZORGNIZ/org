<template>
  <div class="asp" v-loading="loading">
    <div class="asp-headbar">
      <div class="muted tip">
        瀑布流展示已发布评估（月度 / 周度混排，最新在上）。无需筛选，直接往下看即可。
      </div>
      <el-button size="small" :loading="loading" @click="reload">刷新</el-button>
    </div>

    <el-alert
      v-if="error"
      type="error"
      :closable="false"
      show-icon
      class="asp-alert"
      :title="error"
    />

    <div v-if="!items.length && !loading && !error" class="muted empty">
      暂无已发布评估。管理员在「AI管理工作台 → AI综合评估」跑批并确认发布后，这里会按时间瀑布流展示。
    </div>

    <div v-for="it in items" :key="it.runId" class="feed-card">
      <div class="feed-meta">
        <el-tag size="small" :type="it.periodType === 'WEEK' ? 'warning' : 'primary'" effect="plain">
          {{ it.periodLabel || (it.periodType === 'WEEK' ? `周度 ${it.periodKey}` : `月度 ${it.periodKey}`) }}
        </el-tag>
        <span class="muted">发布于 {{ fmtTime(it.publishedAt) }}</span>
      </div>

      <AiScoreReportBody
        v-if="it.score"
        :kind="kind"
        :title="it.title || defaultTitle"
        :period-type="it.periodType"
        :period-key="it.periodKey"
        :score="it.score"
        :members="it.members || []"
        :dept-users="it.users || []"
        :dept-projects="it.projects || []"
      />

      <div v-else class="absent">
        <div class="absent-title">{{ it.periodLabel }} 已发布</div>
        <div class="muted">
          当前账号未纳入本期个人评估名单
          <template v-if="it.summary">
            （本期共评 {{ it.summary.userCount ?? '—' }} 人 · {{ it.summary.projectCount ?? '—' }} 个项目 ·
            {{ it.summary.deptCount ?? '—' }} 个部门）
          </template>
          。管理员账号此前默认不进员工榜；可到
          <a class="link" @click.prevent="goAiMgmt">AI管理工作台 → AI综合评估</a>
          查看全员报告，或重新跑批后即可出现个人卡片。
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { aiScoresApi } from '../api';
import AiScoreReportBody from './AiScoreReportBody.vue';

const props = defineProps<{
  mode: 'me' | 'project' | 'department';
  projectId?: string;
  departmentId?: string;
  initialMonth?: string;
}>();

const router = useRouter();
const loading = ref(false);
const error = ref('');
const items = ref<any[]>([]);

const kind = computed(() =>
  props.mode === 'me' ? 'user' : props.mode === 'project' ? 'project' : 'department',
);

const defaultTitle = computed(() => {
  if (props.mode === 'me') return '我的评估报告';
  if (props.mode === 'project') return '项目评估报告';
  return '部门评估报告';
});

function fmtTime(v: string) {
  return v ? String(v).slice(0, 19).replace('T', ' ') : '—';
}

function goAiMgmt() {
  router.push({ path: '/ai-mgmt', query: { tab: 'scores' } });
}

async function reload() {
  loading.value = true;
  error.value = '';
  items.value = [];
  try {
    let r: any = null;
    if (props.mode === 'me') {
      r = await aiScoresApi.meFeed();
    } else if (props.mode === 'project' && props.projectId) {
      r = await aiScoresApi.projectFeed(props.projectId);
    } else if (props.mode === 'department' && props.departmentId) {
      r = await aiScoresApi.departmentFeed(props.departmentId);
    }
    items.value = Array.isArray(r?.items) ? r.items : [];
  } catch (e: any) {
    error.value = e?.response?.data?.message || e?.message || '加载评估失败，请稍后重试';
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.projectId, props.departmentId, props.mode],
  () => reload(),
);

onMounted(reload);
</script>

<style scoped>
.asp-headbar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.asp-alert {
  margin-bottom: 12px;
}
.tip {
  font-size: 13px;
  line-height: 1.5;
}
.feed-card {
  margin-bottom: 18px;
  padding-bottom: 6px;
  border-bottom: 1px dashed #e5edf8;
}
.feed-card:last-child {
  border-bottom: none;
}
.feed-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.absent {
  padding: 14px 12px;
  background: #f7faff;
  border-radius: 8px;
}
.absent-title {
  font-weight: 600;
  margin-bottom: 6px;
}
.link {
  color: #428bff;
  cursor: pointer;
}
.empty {
  padding: 28px 8px;
}
.muted {
  color: #909399;
  font-size: 13px;
  line-height: 1.6;
}
</style>
