<template>
  <div class="asp" v-loading="loading">
    <div class="asp-toolbar">
      <el-radio-group v-model="periodType" size="small" @change="onPeriodTypeChange">
        <el-radio-button value="MONTH">月度</el-radio-button>
        <el-radio-button value="WEEK">周度</el-radio-button>
      </el-radio-group>
      <el-date-picker
        v-if="periodType === 'MONTH'"
        v-model="period"
        type="month"
        value-format="YYYY-MM"
        placeholder="评估月"
        size="small"
        style="width: 140px"
        @change="reload"
      />
      <el-select
        v-else
        v-model="period"
        size="small"
        filterable
        allow-create
        default-first-option
        placeholder="如 2026-W09"
        style="width: 150px"
        @change="reload"
      >
        <el-option v-for="w in weekOptions" :key="w" :label="w" :value="w" />
      </el-select>
      <el-button size="small" :loading="loading" @click="reload">刷新</el-button>
      <span v-if="publishedAt" class="muted">已发布于 {{ publishedAt }}</span>
      <span v-else class="muted">本周期暂无已发布评估</span>
    </div>

    <div v-if="!score" class="muted empty">
      暂无整页评估报告。管理员在「AI 管理 → AI综合评估」跑批并确认发布后，这里会显示多维报告。
    </div>

    <AiScoreReportBody
      v-else
      :kind="kind"
      :title="title"
      :period-type="periodType"
      :period-key="period"
      :score="score"
      :members="memberRows"
      :dept-users="deptUsers"
      :dept-projects="deptProjects"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import dayjs from 'dayjs';
import { aiScoresApi } from '../api';
import AiScoreReportBody from './AiScoreReportBody.vue';

function isoWeekKey(date = new Date()): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const props = defineProps<{
  mode: 'me' | 'project' | 'department';
  projectId?: string;
  departmentId?: string;
  initialMonth?: string;
}>();

const loading = ref(false);
const periodType = ref<'MONTH' | 'WEEK'>('MONTH');
const period = ref(props.initialMonth || dayjs().format('YYYY-MM'));
const score = ref<any>(null);
const publishedAt = ref('');
const memberRows = ref<any[]>([]);
const deptUsers = ref<any[]>([]);
const deptProjects = ref<any[]>([]);

const weekOptions = computed(() => {
  const list: string[] = [];
  const d = new Date();
  for (let i = 0; i < 12; i++) {
    const x = new Date(d);
    x.setDate(d.getDate() - i * 7);
    list.push(isoWeekKey(x));
  }
  return [...new Set(list)];
});

const kind = computed(() =>
  props.mode === 'me' ? 'user' : props.mode === 'project' ? 'project' : 'department',
);

const title = computed(() => {
  if (props.mode === 'me') return score.value?.userName || '我的评估报告';
  if (props.mode === 'project') return score.value?.projectName || '项目评估报告';
  return score.value?.departmentName || '部门评估报告';
});

function onPeriodTypeChange() {
  if (periodType.value === 'WEEK') period.value = weekOptions.value[0] || period.value;
  else period.value = dayjs().format('YYYY-MM');
  reload();
}

async function reload() {
  loading.value = true;
  score.value = null;
  memberRows.value = [];
  deptUsers.value = [];
  deptProjects.value = [];
  publishedAt.value = '';
  const q = { periodType: periodType.value, period: period.value, month: period.value };
  try {
    if (props.mode === 'me') {
      const r = await aiScoresApi.me(q);
      score.value = r?.score || null;
      publishedAt.value = r?.publishedAt ? String(r.publishedAt).slice(0, 19).replace('T', ' ') : '';
    } else if (props.mode === 'project' && props.projectId) {
      const r = await aiScoresApi.project(props.projectId, q);
      score.value = r?.score || null;
      publishedAt.value = r?.publishedAt ? String(r.publishedAt).slice(0, 19).replace('T', ' ') : '';
      memberRows.value = Array.isArray(r?.score?.memberScores) ? r.score.memberScores : [];
    } else if (props.mode === 'department' && props.departmentId) {
      const r = await aiScoresApi.department(props.departmentId, q);
      score.value = r?.score || null;
      publishedAt.value = r?.publishedAt ? String(r.publishedAt).slice(0, 19).replace('T', ' ') : '';
      deptUsers.value = Array.isArray(r?.users) ? r.users : [];
      deptProjects.value = Array.isArray(r?.projects) ? r.projects : [];
    }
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
.asp-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.empty {
  padding: 28px 8px;
}
.muted {
  color: #909399;
  font-size: 13px;
}
</style>
