<template>
  <div class="asa" v-loading="loading">
    <div class="muted tip">
      <strong>AI 综合评估</strong>：每人 / 每项目 / 每部门一份<strong>多维整页报告</strong>。
      支持<strong>月度</strong>与<strong>周度</strong>；同一周期可反复跑批（如每天更新），确认发布后，
      工作台「AI评估」、项目「AI项目管理」、部门「AI部门管理」看到同一份整页视图。
      部门报告下可下钻成员与关联项目；独立项目从项目维度查看。
    </div>

    <div class="asa-bar">
      <el-radio-group v-model="periodType" size="small" @change="onPeriodTypeChange">
        <el-radio-button value="MONTH">月度</el-radio-button>
        <el-radio-button value="WEEK">周度</el-radio-button>
      </el-radio-group>
      <el-date-picker
        v-if="periodType === 'MONTH'"
        v-model="period"
        type="month"
        value-format="YYYY-MM"
        size="small"
        style="width: 140px"
      />
      <el-select v-else v-model="period" size="small" filterable allow-create style="width: 150px">
        <el-option v-for="w in weekOptions" :key="w" :label="w" :value="w" />
      </el-select>
      <el-button type="primary" size="small" :loading="running" @click="run(false)">跑批生成草稿</el-button>
      <el-button type="success" size="small" :loading="running" @click="run(true)">跑批并发布</el-button>
      <el-button
        size="small"
        type="warning"
        :disabled="!current || current.status === 'PUBLISHED'"
        :loading="publishing"
        @click="publish"
      >确认发布</el-button>
      <el-button size="small" :loading="loading" @click="loadRuns">刷新</el-button>
    </div>

    <div class="asa-sch">
      <div class="sch-row">
        <b>月度定时</b>
        <el-switch v-model="sch.enabled" @change="saveSch" />
        <span class="muted">每月</span>
        <el-input-number v-model="sch.day" :min="1" :max="28" size="small" @change="saveSch" />
        <span class="muted">日</span>
        <el-time-select v-model="sch.time" start="00:00" step="00:30" end="23:30" size="small" class="t" @change="saveSch" />
        <span class="muted">评估上月</span>
        <span v-if="sch.next" class="muted">下次 {{ sch.next }}</span>
      </div>
      <div class="sch-row">
        <b>周度定时</b>
        <el-switch v-model="sch.weeklyEnabled" @change="saveSch" />
        <span class="muted">每</span>
        <el-select v-model="sch.weeklyWeekday" size="small" style="width: 100px" @change="saveSch">
          <el-option v-for="d in weekdays" :key="d.v" :label="d.l" :value="d.v" />
        </el-select>
        <el-time-select
          v-model="sch.weeklyTime"
          start="00:00"
          step="00:30"
          end="23:30"
          size="small"
          class="t"
          @change="saveSch"
        />
        <span class="muted">评估上周</span>
        <span v-if="sch.weeklyNext" class="muted">下次 {{ sch.weeklyNext }}</span>
      </div>
      <el-checkbox v-model="sch.autoPublish" @change="saveSch">定时后自动发布</el-checkbox>
    </div>

    <el-table :data="runs" size="small" highlight-current-row @current-change="onPick" max-height="200" class="asa-runs">
      <el-table-column label="周期" min-width="110">
        <template #default="{ row }">
          <el-tag size="small" effect="plain">{{ row.periodType === 'WEEK' ? '周' : '月' }}</el-tag>
          {{ row.periodKey || row.month }}
        </template>
      </el-table-column>
      <el-table-column label="状态" width="90">
        <template #default="{ row }">
          <el-tag size="small" :type="statusType(row.status)">{{ statusLabel(row.status) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="摘要" min-width="160">
        <template #default="{ row }">
          <span v-if="row.summary" class="muted">
            人{{ row.summary.userCount }} / 项{{ row.summary.projectCount }} / 部{{ row.summary.deptCount }}
          </span>
          <span v-else-if="row.error" class="danger">{{ row.error }}</span>
        </template>
      </el-table-column>
      <el-table-column label="时间" width="150">
        <template #default="{ row }">{{ fmtTime(row.createdAt) }}</template>
      </el-table-column>
    </el-table>

    <div v-if="detail" class="asa-body">
      <el-radio-group v-model="viewTab" size="small" class="view-tabs">
        <el-radio-button value="users">员工报告</el-radio-button>
        <el-radio-button value="projects">项目报告</el-radio-button>
        <el-radio-button value="depts">部门报告</el-radio-button>
        <el-radio-button value="tree">部门→项目层级</el-radio-button>
      </el-radio-group>

      <div v-if="viewTab === 'users'" class="list-grid">
        <button
          v-for="u in detail.users || []"
          :key="u.userId"
          type="button"
          class="card"
          @click="openReport('user', u)"
        >
          <div class="card-title">{{ u.userName }}</div>
          <div class="card-sub">{{ u.departmentName || '无部门' }} · 公司#{{ u.rankCompany }}</div>
          <div class="card-score">{{ u.totalScore }}</div>
          <div class="card-dims">
            到岗{{ u.dimAttendance }} · 日报{{ u.dimDaily }} · 任务{{ u.dimTask }}
          </div>
          <div class="card-cmt">{{ u.comment || '查看整页报告' }}</div>
        </button>
      </div>

      <div v-else-if="viewTab === 'projects'" class="list-grid">
        <button
          v-for="p in detail.projects || []"
          :key="p.projectId"
          type="button"
          class="card"
          @click="openReport('project', p)"
        >
          <div class="card-title">{{ p.projectName }}</div>
          <div class="card-sub">
            {{ (p.departmentNames || []).join('、') || '独立项目' }} · #{{ p.rankCompany }}
          </div>
          <div class="card-score">{{ p.totalScore }}</div>
          <div class="card-dims">排期{{ p.dimSchedule }} · 任务{{ p.dimTask }} · 完整度{{ p.dimCompleteness }}</div>
          <div class="card-cmt">{{ p.comment || '查看整页报告' }}</div>
        </button>
      </div>

      <div v-else-if="viewTab === 'depts'" class="list-grid">
        <button
          v-for="d in detail.depts || []"
          :key="d.departmentId"
          type="button"
          class="card"
          @click="openReport('department', d)"
        >
          <div class="card-title">{{ d.departmentName }}</div>
          <div class="card-sub">公司#{{ d.rankCompany }}</div>
          <div class="card-score">{{ d.totalScore }}</div>
          <div class="card-dims">人员{{ d.dimPeople }} · 项目{{ d.dimProjects }} · 纪律{{ d.dimDiscipline }}</div>
          <div class="card-cmt">{{ d.comment || '查看整页报告' }}</div>
        </button>
      </div>

      <div v-else class="tree">
        <div v-for="d in detail.depts || []" :key="d.departmentId" class="tree-block">
          <button type="button" class="tree-dept" @click="openReport('department', d)">
            <b>{{ d.departmentName }}</b>
            <span>{{ d.totalScore }} 分</span>
          </button>
          <div class="tree-projects">
            <button
              v-for="p in projectsOfDept(d.departmentId)"
              :key="p.projectId"
              type="button"
              class="tree-proj"
              @click="openReport('project', p)"
            >
              <span>{{ p.projectName }}</span>
              <b>{{ p.totalScore }}</b>
            </button>
            <div v-if="!projectsOfDept(d.departmentId).length" class="muted">暂无关联项目</div>
          </div>
          <div class="tree-users">
            <button
              v-for="u in usersOfDept(d.departmentId).slice(0, 12)"
              :key="u.userId"
              type="button"
              class="tree-user"
              @click="openReport('user', u)"
            >
              {{ u.userName }} · {{ u.totalScore }}
            </button>
          </div>
        </div>
        <div v-if="standaloneProjects.length" class="tree-block">
          <div class="tree-dept muted-title">独立项目（未挂部门）</div>
          <div class="tree-projects">
            <button
              v-for="p in standaloneProjects"
              :key="p.projectId"
              type="button"
              class="tree-proj"
              @click="openReport('project', p)"
            >
              <span>{{ p.projectName }}</span>
              <b>{{ p.totalScore }}</b>
            </button>
          </div>
        </div>
      </div>
    </div>

    <el-drawer v-model="drawer" size="min(92vw, 720px)" :title="drawerTitle" destroy-on-close>
      <AiScoreReportBody
        v-if="drawerScore"
        :kind="drawerKind"
        :title="drawerTitle"
        :period-type="current?.periodType || periodType"
        :period-key="current?.periodKey || period"
        :score="drawerScore"
        :members="drawerMembers"
        :dept-users="drawerDeptUsers"
        :dept-projects="drawerDeptProjects"
        @open-user="(row) => openReport('user', findUser(row))"
        @open-project="(row) => openReport('project', findProject(row))"
      />
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import dayjs from 'dayjs';
import { aiMgmtApi } from '../api';
import AiScoreReportBody from './AiScoreReportBody.vue';

const props = defineProps<{ focus?: 'users' | 'projects' | 'depts' }>();

function isoWeekKey(date = new Date()): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const loading = ref(false);
const running = ref(false);
const publishing = ref(false);
const periodType = ref<'MONTH' | 'WEEK'>('MONTH');
const period = ref(dayjs().format('YYYY-MM'));
const runs = ref<any[]>([]);
const current = ref<any>(null);
const detail = ref<any>(null);
const viewTab = ref(props.focus || 'users');
const drawer = ref(false);
const drawerKind = ref<'user' | 'project' | 'department'>('user');
const drawerScore = ref<any>(null);
const drawerTitle = ref('');
const drawerMembers = ref<any[]>([]);
const drawerDeptUsers = ref<any[]>([]);
const drawerDeptProjects = ref<any[]>([]);

const sch = reactive({
  enabled: false,
  day: 1,
  time: '09:00',
  autoPublish: false,
  next: '' as string | null,
  weeklyEnabled: false,
  weeklyWeekday: 1,
  weeklyTime: '09:00',
  weeklyNext: '' as string | null,
});

const weekdays = [
  { v: 1, l: '周一' },
  { v: 2, l: '周二' },
  { v: 3, l: '周三' },
  { v: 4, l: '周四' },
  { v: 5, l: '周五' },
  { v: 6, l: '周六' },
  { v: 7, l: '周日' },
];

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

const standaloneProjects = computed(() =>
  (detail.value?.projects || []).filter((p: any) => !(p.departmentIds || []).length),
);

function projectsOfDept(departmentId: string) {
  return (detail.value?.projects || []).filter((p: any) => (p.departmentIds || []).includes(departmentId));
}
function usersOfDept(departmentId: string) {
  return (detail.value?.users || []).filter((u: any) => u.departmentId === departmentId);
}
function findUser(row: any) {
  const id = row.userId || row.id;
  return (detail.value?.users || []).find((u: any) => u.userId === id) || row;
}
function findProject(row: any) {
  const id = row.projectId || row.id;
  return (detail.value?.projects || []).find((p: any) => p.projectId === id) || row;
}

function statusLabel(s: string) {
  return ({ RUNNING: '计算中', DRAFT: '待发布', PUBLISHED: '已发布', FAILED: '失败' } as any)[s] || s;
}
function statusType(s: string) {
  return ({ RUNNING: 'info', DRAFT: 'warning', PUBLISHED: 'success', FAILED: 'danger' } as any)[s] || 'info';
}
function fmtTime(v: string) {
  return v ? String(v).slice(0, 19).replace('T', ' ') : '';
}

function onPeriodTypeChange() {
  period.value = periodType.value === 'WEEK' ? weekOptions.value[0] : dayjs().format('YYYY-MM');
  loadRuns();
}

function openReport(kind: 'user' | 'project' | 'department', row: any) {
  if (!row) return;
  drawerKind.value = kind;
  drawerScore.value = row;
  drawerMembers.value = [];
  drawerDeptUsers.value = [];
  drawerDeptProjects.value = [];
  if (kind === 'user') {
    drawerTitle.value = row.userName || '个人报告';
  } else if (kind === 'project') {
    drawerTitle.value = row.projectName || '项目报告';
    drawerMembers.value = Array.isArray(row.memberScores) ? row.memberScores : [];
  } else {
    drawerTitle.value = row.departmentName || '部门报告';
    drawerDeptUsers.value = usersOfDept(row.departmentId);
    drawerDeptProjects.value = projectsOfDept(row.departmentId);
  }
  drawer.value = true;
}

async function loadRuns() {
  loading.value = true;
  try {
    const r = await aiMgmtApi.scoreRuns({
      month: period.value,
      periodType: periodType.value,
    });
    runs.value = r?.runs || [];
    if (runs.value.length) await onPick(runs.value[0]);
    else {
      current.value = null;
      detail.value = null;
    }
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '加载批次失败');
  } finally {
    loading.value = false;
  }
}

async function onPick(row: any) {
  if (!row?.id) return;
  current.value = row;
  loading.value = true;
  try {
    detail.value = await aiMgmtApi.scoreRun(row.id);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '加载详情失败');
  } finally {
    loading.value = false;
  }
}

async function run(publishNow: boolean) {
  running.value = true;
  try {
    ElMessage.info(publishNow ? '跑批并发布中…' : '跑批生成中（含多维报告）…');
    const r = await aiMgmtApi.scoreRunStart({
      periodType: periodType.value,
      period: period.value,
      month: period.value,
      publish: publishNow,
    });
    ElMessage.success(publishNow ? '已跑批并发布' : '草稿已生成，可打开卡片查看整页报告后发布');
    await loadRuns();
    if (r?.id) await onPick(r);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '跑批失败');
  } finally {
    running.value = false;
  }
}

async function publish() {
  if (!current.value?.id) return;
  try {
    await ElMessageBox.confirm('发布后，成员/项目/部门页将看到本周期这份整页评估。确认？', '确认发布', {
      type: 'warning',
    });
  } catch {
    return;
  }
  publishing.value = true;
  try {
    await aiMgmtApi.scorePublish(current.value.id);
    ElMessage.success('已发布');
    await loadRuns();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '发布失败');
  } finally {
    publishing.value = false;
  }
}

async function loadSch() {
  try {
    const r = await aiMgmtApi.scoreSchedule();
    sch.enabled = !!r?.enabled;
    sch.day = r?.day || 1;
    sch.time = r?.time || '09:00';
    sch.autoPublish = !!r?.autoPublish;
    sch.next = r?.next || '';
    sch.weeklyEnabled = !!r?.weeklyEnabled;
    sch.weeklyWeekday = r?.weeklyWeekday || 1;
    sch.weeklyTime = r?.weeklyTime || '09:00';
    sch.weeklyNext = r?.weeklyNext || '';
  } catch {
    /* ignore */
  }
}

let schTimer: any = null;
function saveSch() {
  clearTimeout(schTimer);
  schTimer = setTimeout(async () => {
    try {
      const r = await aiMgmtApi.scoreScheduleSave({
        enabled: sch.enabled,
        day: sch.day,
        time: sch.time,
        autoPublish: sch.autoPublish,
        weeklyEnabled: sch.weeklyEnabled,
        weeklyWeekday: sch.weeklyWeekday,
        weeklyTime: sch.weeklyTime,
      });
      sch.next = r?.next || '';
      sch.weeklyNext = r?.weeklyNext || '';
      ElMessage.success('定时已保存');
    } catch (e: any) {
      ElMessage.error(e?.response?.data?.message || '定时保存失败');
    }
  }, 400);
}

watch(period, () => loadRuns());
watch(
  () => props.focus,
  (v) => {
    if (v) viewTab.value = v;
  },
);

onMounted(async () => {
  await Promise.all([loadRuns(), loadSch()]);
});
</script>

<style scoped>
.tip {
  margin-bottom: 12px;
  font-size: 13px;
  line-height: 1.6;
}
.asa-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
}
.asa-sch {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 12px;
  padding: 10px 12px;
  background: #f7f9fc;
  border-radius: 8px;
  font-size: 13px;
}
.sch-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.asa-sch .t {
  width: 110px;
}
.asa-runs {
  margin-bottom: 12px;
}
.view-tabs {
  margin-bottom: 12px;
}
.list-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
}
.card {
  border: 1px solid #e5edf8;
  border-radius: 12px;
  padding: 12px 14px;
  background: #fff;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.card:hover {
  border-color: #8cc2ff;
  box-shadow: 0 6px 18px rgba(27, 79, 168, 0.08);
}
.card-title {
  font-weight: 700;
  font-size: 14px;
}
.card-sub {
  color: #909399;
  font-size: 12px;
  margin-top: 2px;
}
.card-score {
  font-size: 28px;
  font-weight: 800;
  color: #1b4fa8;
  margin: 6px 0 4px;
}
.card-dims {
  font-size: 12px;
  color: #606266;
}
.card-cmt {
  margin-top: 8px;
  font-size: 12px;
  color: #606266;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.tree-block {
  border: 1px solid #e8eef6;
  border-radius: 12px;
  padding: 12px;
  margin-bottom: 10px;
  background: #fff;
}
.tree-dept {
  display: flex;
  justify-content: space-between;
  width: 100%;
  border: none;
  background: #f5f8fd;
  border-radius: 8px;
  padding: 10px 12px;
  cursor: pointer;
  font-size: 14px;
}
.muted-title {
  font-weight: 600;
  margin-bottom: 8px;
}
.tree-projects {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 6px;
  margin-top: 8px;
}
.tree-proj {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  border: 1px solid #eef3fa;
  background: #fafcff;
  border-radius: 8px;
  padding: 8px 10px;
  cursor: pointer;
  font-size: 13px;
}
.tree-users {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.tree-user {
  border: none;
  background: #eef5ff;
  color: #1b4fa8;
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
}
.danger {
  color: #f56c6c;
}
.muted {
  color: #909399;
}
</style>
