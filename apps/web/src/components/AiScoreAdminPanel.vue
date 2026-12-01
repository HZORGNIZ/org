<template>
  <div class="asa" v-loading="loading">
    <div class="muted tip">
      按自然月综合评估<strong>员工 / 项目 / 部门</strong>。到岗口径=日报工时&gt;0。管理员手动跑批或定时跑出草稿，
      <strong>确认发布</strong>后，工作台「AI评估」、项目「AI项目管理」、部门「AI部门管理」才会看到这份数据。
    </div>

    <div class="asa-bar">
      <el-date-picker v-model="month" type="month" value-format="YYYY-MM" size="small" style="width: 140px" />
      <el-button type="primary" size="small" :loading="running" @click="run(false)">跑批生成草稿</el-button>
      <el-button type="success" size="small" :loading="running" @click="run(true)">跑批并直接发布</el-button>
      <el-button
        size="small"
        type="warning"
        :disabled="!current || current.status === 'PUBLISHED'"
        :loading="publishing"
        @click="publish"
      >确认发布当前草稿</el-button>
      <el-button size="small" :loading="loading" @click="loadRuns">刷新批次</el-button>
    </div>

    <div class="asa-sch page-card-inner">
      <b>定时跑批</b>
      <el-switch v-model="sch.enabled" @change="saveSch" />
      <span class="muted">每月</span>
      <el-input-number v-model="sch.day" :min="1" :max="28" size="small" @change="saveSch" />
      <span class="muted">日</span>
      <el-time-select v-model="sch.time" start="00:00" step="00:30" end="23:30" size="small" class="t" @change="saveSch" />
      <span class="muted">评估上月</span>
      <el-checkbox v-model="sch.autoPublish" @change="saveSch">定时后自动发布</el-checkbox>
      <span v-if="sch.next" class="muted">下次 {{ sch.next }}</span>
    </div>

    <div class="asa-runs">
      <el-table :data="runs" size="small" highlight-current-row @current-change="onPick" max-height="220">
        <el-table-column label="月份" prop="month" width="90" />
        <el-table-column label="状态" width="100">
          <template #default="{ row }">
            <el-tag size="small" :type="statusType(row.status)">{{ statusLabel(row.status) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="触发" prop="trigger" width="80" />
        <el-table-column label="摘要" min-width="180">
          <template #default="{ row }">
            <span v-if="row.summary" class="muted">
              人{{ row.summary.userCount }} / 项{{ row.summary.projectCount }} / 部{{ row.summary.deptCount }}
            </span>
            <span v-else-if="row.error" class="danger">{{ row.error }}</span>
          </template>
        </el-table-column>
        <el-table-column label="创建时间" width="160">
          <template #default="{ row }">{{ fmtTime(row.createdAt) }}</template>
        </el-table-column>
      </el-table>
    </div>

    <el-tabs v-if="detail" v-model="viewTab" class="asa-tabs">
      <el-tab-pane label="员工" name="users">
        <el-table :data="detail.users || []" size="small" max-height="480">
          <el-table-column label="公司排名" prop="rankCompany" width="90" sortable />
          <el-table-column label="成员" prop="userName" min-width="100" />
          <el-table-column label="部门" prop="departmentName" width="110" />
          <el-table-column label="总分" prop="totalScore" width="70" sortable />
          <el-table-column label="到岗" prop="dimAttendance" width="70" />
          <el-table-column label="日报" prop="dimDaily" width="70" />
          <el-table-column label="任务" prop="dimTask" width="70" />
          <el-table-column label="贡献" prop="dimContribute" width="70" />
          <el-table-column label="完整度" prop="dimCompleteness" width="80" />
          <el-table-column label="点评" prop="comment" min-width="180" show-overflow-tooltip />
        </el-table>
      </el-tab-pane>
      <el-tab-pane label="项目" name="projects">
        <el-table :data="detail.projects || []" size="small" max-height="480">
          <el-table-column label="排名" prop="rankCompany" width="70" sortable />
          <el-table-column label="项目" prop="projectName" min-width="140" />
          <el-table-column label="总分" prop="totalScore" width="70" sortable />
          <el-table-column label="排期" prop="dimSchedule" width="70" />
          <el-table-column label="任务" prop="dimTask" width="70" />
          <el-table-column label="完整度" prop="dimCompleteness" width="80" />
          <el-table-column label="到岗" prop="dimAttendance" width="70" />
          <el-table-column label="点评" prop="comment" min-width="180" show-overflow-tooltip />
        </el-table>
      </el-tab-pane>
      <el-tab-pane label="部门" name="depts">
        <el-table :data="detail.depts || []" size="small" max-height="480">
          <el-table-column label="排名" prop="rankCompany" width="70" sortable />
          <el-table-column label="部门" prop="departmentName" min-width="120" />
          <el-table-column label="总分" prop="totalScore" width="70" sortable />
          <el-table-column label="人员" prop="dimPeople" width="70" />
          <el-table-column label="项目" prop="dimProjects" width="70" />
          <el-table-column label="纪律" prop="dimDiscipline" width="70" />
          <el-table-column label="点评" prop="comment" min-width="180" show-overflow-tooltip />
        </el-table>
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import dayjs from 'dayjs';
import { aiMgmtApi } from '../api';

const props = defineProps<{ focus?: 'users' | 'projects' | 'depts' }>();

const loading = ref(false);
const running = ref(false);
const publishing = ref(false);
const month = ref(dayjs().format('YYYY-MM'));
const runs = ref<any[]>([]);
const current = ref<any>(null);
const detail = ref<any>(null);
const viewTab = ref(props.focus || 'users');
const sch = reactive({
  enabled: false,
  day: 1,
  time: '09:00',
  autoPublish: false,
  next: '' as string | null,
});

function statusLabel(s: string) {
  return ({ RUNNING: '计算中', DRAFT: '待发布', PUBLISHED: '已发布', FAILED: '失败' } as any)[s] || s;
}
function statusType(s: string) {
  return ({ RUNNING: 'info', DRAFT: 'warning', PUBLISHED: 'success', FAILED: 'danger' } as any)[s] || 'info';
}
function fmtTime(v: string) {
  return v ? String(v).slice(0, 19).replace('T', ' ') : '';
}

async function loadRuns() {
  loading.value = true;
  try {
    const r = await aiMgmtApi.scoreRuns(month.value);
    runs.value = r?.runs || [];
    if (!month.value && r?.defaultMonth) month.value = r.defaultMonth;
    if (runs.value.length) {
      await onPick(runs.value[0]);
    } else {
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

async function run(publish: boolean) {
  running.value = true;
  try {
    ElMessage.info(publish ? '跑批并发布中，可能需要几分钟…' : '跑批生成中，可能需要几分钟…');
    const r = await aiMgmtApi.scoreRunStart({ month: month.value, publish });
    ElMessage.success(publish ? '已跑批并发布' : '草稿已生成，请确认后发布');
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
    await ElMessageBox.confirm('发布后，成员/项目/部门页将看到本月这份评估。确认？', '确认发布', {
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
      });
      sch.next = r?.next || '';
      ElMessage.success('定时已保存');
    } catch (e: any) {
      ElMessage.error(e?.response?.data?.message || '定时保存失败');
    }
  }, 400);
}

watch(month, () => loadRuns());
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
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
  padding: 10px 12px;
  background: #f7f9fc;
  border-radius: 8px;
  font-size: 13px;
}
.asa-sch .t {
  width: 110px;
}
.asa-runs {
  margin-bottom: 12px;
}
.danger {
  color: #f56c6c;
}
</style>
