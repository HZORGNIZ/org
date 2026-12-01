<template>
  <div class="asp" v-loading="loading">
    <div class="asp-toolbar">
      <el-date-picker
        v-model="month"
        type="month"
        value-format="YYYY-MM"
        placeholder="评估月"
        size="small"
        style="width: 140px"
        @change="reload"
      />
      <el-button size="small" :loading="loading" @click="reload">刷新</el-button>
      <span v-if="publishedAt" class="muted">已发布于 {{ publishedAt }}</span>
      <span v-else class="muted">本月暂无已发布评估</span>
    </div>

    <div v-if="!score && !adminRun" class="muted empty">
      暂无数据。请管理员在「AI 管理」跑批并确认发布后，这里会显示评分与报告。
    </div>

    <!-- 个人 / 单项目 / 单部门 摘要卡 -->
    <div v-if="score" class="asp-card">
      <div class="asp-head">
        <div>
          <div class="asp-title">{{ title }}</div>
          <div class="muted">{{ month }} · 综合分</div>
        </div>
        <div class="asp-score">{{ score.totalScore }}</div>
      </div>
      <div class="asp-dims">
        <div v-for="d in dims" :key="d.key" class="asp-dim">
          <span class="muted">{{ d.label }}</span>
          <b>{{ d.value }}</b>
        </div>
      </div>
      <div v-if="score.rankCompany" class="asp-rank muted">
        公司排名第 {{ score.rankCompany }} 名
        <template v-if="score.rankDept"> · 部门内第 {{ score.rankDept }} 名</template>
      </div>
      <div v-if="score.comment" class="asp-comment">{{ score.comment }}</div>
      <div v-if="score.reportMd" class="asp-report">
        <div class="asp-sec-title">月度报告</div>
        <pre class="asp-md">{{ score.reportMd }}</pre>
      </div>
    </div>

    <!-- 项目内成员贡献 -->
    <div v-if="memberRows.length" class="asp-card">
      <div class="asp-sec-title">成员贡献（同月个人评估）</div>
      <el-table :data="memberRows" size="small" max-height="360">
        <el-table-column label="成员" prop="name" min-width="100" />
        <el-table-column label="综合分" prop="score" width="80" sortable />
        <el-table-column label="到岗天" prop="attendDays" width="80" />
        <el-table-column label="任务维" prop="dimTask" width="80" />
        <el-table-column label="到岗维" prop="dimAttendance" width="80" />
      </el-table>
    </div>

    <!-- 部门下：人员榜 / 项目榜 -->
    <div v-if="deptUsers.length" class="asp-card">
      <div class="asp-sec-title">部门成员排名</div>
      <el-table :data="deptUsers" size="small" max-height="360">
        <el-table-column label="排名" prop="rankDept" width="70" />
        <el-table-column label="成员" prop="userName" min-width="100" />
        <el-table-column label="综合分" prop="totalScore" width="80" sortable />
        <el-table-column label="到岗" prop="dimAttendance" width="70" />
        <el-table-column label="日报" prop="dimDaily" width="70" />
        <el-table-column label="任务" prop="dimTask" width="70" />
        <el-table-column label="点评" prop="comment" min-width="160" show-overflow-tooltip />
      </el-table>
    </div>
    <div v-if="deptProjects.length" class="asp-card">
      <div class="asp-sec-title">部门项目排名</div>
      <el-table :data="deptProjects" size="small" max-height="360">
        <el-table-column label="项目" prop="projectName" min-width="140" />
        <el-table-column label="综合分" prop="totalScore" width="80" sortable />
        <el-table-column label="排期" prop="dimSchedule" width="70" />
        <el-table-column label="任务" prop="dimTask" width="70" />
        <el-table-column label="完整度" prop="dimCompleteness" width="80" />
        <el-table-column label="点评" prop="comment" min-width="160" show-overflow-tooltip />
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import dayjs from 'dayjs';
import { aiScoresApi } from '../api';

const props = defineProps<{
  mode: 'me' | 'project' | 'department';
  projectId?: string;
  departmentId?: string;
  initialMonth?: string;
}>();

const loading = ref(false);
const month = ref(props.initialMonth || dayjs().format('YYYY-MM'));
const score = ref<any>(null);
const publishedAt = ref('');
const adminRun = ref(false);
const memberRows = ref<any[]>([]);
const deptUsers = ref<any[]>([]);
const deptProjects = ref<any[]>([]);

const title = computed(() => {
  if (props.mode === 'me') return '我的 AI 评估';
  if (props.mode === 'project') return '项目 AI 评估';
  return '部门 AI 评估';
});

const dims = computed(() => {
  const s = score.value;
  if (!s) return [];
  if (props.mode === 'me') {
    return [
      { key: 'a', label: '到岗', value: s.dimAttendance },
      { key: 'd', label: '日报', value: s.dimDaily },
      { key: 't', label: '任务', value: s.dimTask },
      { key: 'c', label: '贡献', value: s.dimContribute },
      { key: 'f', label: '完整度', value: s.dimCompleteness },
    ];
  }
  if (props.mode === 'project') {
    return [
      { key: 's', label: '排期', value: s.dimSchedule },
      { key: 't', label: '任务', value: s.dimTask },
      { key: 'f', label: '完整度', value: s.dimCompleteness },
      { key: 'a', label: '到岗', value: s.dimAttendance },
    ];
  }
  return [
    { key: 'p', label: '人员执行', value: s.dimPeople },
    { key: 'j', label: '项目推进', value: s.dimProjects },
    { key: 'd', label: '纪律', value: s.dimDiscipline },
  ];
});

async function reload() {
  loading.value = true;
  score.value = null;
  memberRows.value = [];
  deptUsers.value = [];
  deptProjects.value = [];
  publishedAt.value = '';
  try {
    if (props.mode === 'me') {
      const r = await aiScoresApi.me(month.value);
      score.value = r?.score || null;
      publishedAt.value = r?.publishedAt ? String(r.publishedAt).slice(0, 19).replace('T', ' ') : '';
    } else if (props.mode === 'project' && props.projectId) {
      const r = await aiScoresApi.project(props.projectId, month.value);
      score.value = r?.score || null;
      publishedAt.value = r?.publishedAt ? String(r.publishedAt).slice(0, 19).replace('T', ' ') : '';
      const ms = Array.isArray(r?.score?.memberScores) ? r.score.memberScores : [];
      memberRows.value = ms;
    } else if (props.mode === 'department' && props.departmentId) {
      const r = await aiScoresApi.department(props.departmentId, month.value);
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
  margin-bottom: 12px;
}
.asp-card {
  border: 1px solid #e8eef6;
  border-radius: 10px;
  padding: 14px;
  background: #fff;
  margin-bottom: 12px;
}
.asp-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.asp-title {
  font-weight: 600;
  font-size: 15px;
}
.asp-score {
  font-size: 36px;
  font-weight: 700;
  color: #1b4fa8;
  line-height: 1;
}
.asp-dims {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(90px, 1fr));
  gap: 8px;
  margin-top: 12px;
}
.asp-dim {
  background: #f7f9fc;
  border-radius: 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.asp-dim b {
  font-size: 18px;
}
.asp-rank {
  margin-top: 10px;
  font-size: 13px;
}
.asp-comment {
  margin-top: 10px;
  padding: 10px 12px;
  background: #f5f9ff;
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.6;
}
.asp-sec-title {
  font-weight: 600;
  margin-bottom: 8px;
}
.asp-md {
  white-space: pre-wrap;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.6;
  margin: 0;
}
.empty {
  padding: 24px 8px;
}
</style>
