<template>
  <div class="pbc-admin">
    <div class="muted tip">
      按月底查看 PBC <strong>填写完成</strong>与<strong>自评完成</strong>情况；支持按部门 / 项目 / 全部筛选。
      可一键生成 AI 总结（已填人员 + 文案摘要），并对未填 / 未自评成员钉钉催办。
      「AI PBC审核」可设置提交后延时自动代审，并可选自动拆解任务（记录标注为 AI代审）。
    </div>

    <el-form :inline="true" class="filters" @submit.prevent>
      <el-form-item label="月份">
        <el-date-picker v-model="month" type="month" value-format="YYYY-MM" style="width: 140px" />
      </el-form-item>
      <el-form-item label="范围">
        <el-radio-group v-model="scope" size="small" @change="onScopeChange">
          <el-radio-button value="all">全部</el-radio-button>
          <el-radio-button value="department">按部门</el-radio-button>
          <el-radio-button value="project">按项目</el-radio-button>
        </el-radio-group>
      </el-form-item>
      <el-form-item v-if="scope === 'department'" label="部门">
        <el-select v-model="departmentId" filterable clearable placeholder="选择部门" style="width: 200px">
          <el-option
            v-for="d in options.departments"
            :key="d.id"
            :label="`${d.name}（${d.memberCount}）`"
            :value="d.id"
          />
        </el-select>
      </el-form-item>
      <el-form-item v-if="scope === 'project'" label="项目">
        <el-select v-model="projectId" filterable clearable placeholder="选择项目" style="width: 240px">
          <el-option v-for="p in options.projects" :key="p.id" :label="p.name" :value="p.id" />
        </el-select>
      </el-form-item>
      <el-form-item>
        <el-button type="primary" :loading="loading" @click="loadOverview">查询</el-button>
      </el-form-item>
    </el-form>

    <div v-if="summary" class="stats">
      <el-tag>应关注 {{ summary.roster }}</el-tag>
      <el-tag type="success">已填计划 {{ summary.planFilled }}</el-tag>
      <el-tag type="danger">未填/草稿/退回 {{ summary.planMissing }}</el-tag>
      <el-tag type="success">已自评 {{ summary.selfDone }}</el-tag>
      <el-tag type="warning">待自评 {{ summary.selfMissing }}</el-tag>
      <el-tag type="info">已定稿 {{ summary.leaderDone }}</el-tag>
    </div>

    <div class="actions">
      <el-button type="primary" :loading="summarizing" @click="runAiSummary">生成 AI 总结</el-button>
      <el-button type="warning" :loading="reminding === 'plan'" @click="remind('plan', true)">一键催填写</el-button>
      <el-button type="warning" plain :loading="reminding === 'self'" @click="remind('self', true)">一键催自评</el-button>
      <el-button
        :disabled="!selectedIds.length"
        :loading="!!reminding"
        @click="remind(viewMode === 'self' ? 'self' : 'plan', false)"
      >催所选（{{ selectedIds.length }}）</el-button>
    </div>

    <el-radio-group v-model="viewMode" size="small" class="view-mode" @change="onViewModeChange">
      <el-radio-button value="plan">填写人员视图</el-radio-button>
      <el-radio-button value="self">自评视图</el-radio-button>
      <el-radio-button value="missing-plan">未填写名单</el-radio-button>
      <el-radio-button value="missing-self">待自评名单</el-radio-button>
      <el-radio-button value="auto-review">AI PBC审核</el-radio-button>
    </el-radio-group>

    <div v-if="viewMode === 'auto-review'" class="auto-box">
      <div class="auto-card">
        <div class="auto-title">自动代审设置</div>
        <div class="auto-row">
          <span>开启自动代审</span>
          <el-switch v-model="auto.enabled" @change="saveAuto" />
        </div>
        <div class="auto-row">
          <span>成员填写提交后</span>
          <el-radio-group v-model="auto.delayMinutes" size="small" @change="saveAuto">
            <el-radio-button :value="30">半小时代审</el-radio-button>
            <el-radio-button :value="60">一小时代审</el-radio-button>
          </el-radio-group>
        </div>
        <div class="auto-row">
          <el-checkbox v-model="auto.autoDecompose" @change="saveAuto">审批同时自动拆解任务（默认勾选）</el-checkbox>
        </div>
        <div class="muted auto-hint">
          效果等同人工：审批通过并锁定 →（可选）AI 拆解并写入其默认项目任务。审核记录显示「（AI代审）」。
          人工抢先审批/退回会自动取消排队。
        </div>
      </div>

      <div class="auto-card">
        <div class="sum-head">
          <div class="auto-title">AI 代审记录</div>
          <el-button size="small" :loading="logsLoading" @click="loadLogs">刷新记录</el-button>
        </div>
        <el-table :data="autoLogs" size="small" max-height="420" empty-text="暂无 AI 代审记录">
          <el-table-column label="时间" width="160">
            <template #default="{ row }">{{ fmtTime(row.createdAt) }}</template>
          </el-table-column>
          <el-table-column label="月份" prop="month" width="90" />
          <el-table-column label="成员" prop="ownerName" width="100" />
          <el-table-column label="动作" width="130">
            <template #default="{ row }">
              <el-tag size="small" type="success">{{ row.label || 'AI代审' }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="审批人" width="110">
            <template #default> （AI代审） </template>
          </el-table-column>
          <el-table-column label="说明" prop="note" min-width="200" show-overflow-tooltip />
        </el-table>
      </div>
    </div>

    <el-table
      v-else
      v-loading="loading"
      :data="tableRows"
      size="small"
      max-height="480"
      class="table"
      @selection-change="onSel"
    >
      <el-table-column type="selection" width="42" />
      <el-table-column label="姓名" prop="name" width="100" />
      <el-table-column label="部门" prop="departmentName" min-width="120" show-overflow-tooltip />
      <el-table-column v-if="viewMode === 'plan' || viewMode === 'missing-plan'" label="填写状态" width="120">
        <template #default="{ row }">
          <el-tag :type="planTag(row.planStatus)" size="small">{{ row.planLabel }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column v-if="viewMode === 'self' || viewMode === 'missing-self'" label="自评状态" width="130">
        <template #default="{ row }">
          <el-tag :type="selfTag(row.reviewStatus)" size="small">{{ row.selfEvalLabel }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="事项数" prop="itemCount" width="70" />
      <el-table-column label="项目" min-width="160" show-overflow-tooltip>
        <template #default="{ row }">{{ (row.projectNames || []).join('、') || '—' }}</template>
      </el-table-column>
      <el-table-column label="PBC 摘要" min-width="220" show-overflow-tooltip>
        <template #default="{ row }">
          {{
            (row.items || [])
              .slice(0, 3)
              .map((it: any) => it.content)
              .join('；') || '—'
          }}
        </template>
      </el-table-column>
    </el-table>

    <el-card v-if="aiResult" class="summary-card" shadow="never">
      <template #header>
        <div class="sum-head">
          <span>AI 总结{{ aiResult.degraded ? '（规则降级）' : '' }}</span>
          <el-button text type="primary" size="small" @click="copyText(aiResult.summaryMd)">复制总结</el-button>
        </div>
      </template>
      <pre class="md">{{ aiResult.summaryMd }}</pre>
      <div class="push-box">
        <div class="muted">催办推送文案（可按部门/项目范围推给未填人员，复制后也可发群）：</div>
        <el-input :model-value="aiResult.remindTextPlan" type="textarea" :rows="3" readonly class="mt" />
        <el-button class="mt" size="small" @click="copyText(aiResult.remindTextPlan)">复制催填写文案</el-button>
        <el-input :model-value="aiResult.remindTextSelf" type="textarea" :rows="3" readonly class="mt" />
        <el-button class="mt" size="small" @click="copyText(aiResult.remindTextSelf)">复制催自评文案</el-button>
      </div>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiMgmtApi } from '../api';

function thisMonth() {
  const d = new Date();
  const m = `${d.getMonth() + 1}`.padStart(2, '0');
  return `${d.getFullYear()}-${m}`;
}

const month = ref(thisMonth());
const scope = ref<'all' | 'department' | 'project'>('all');
const departmentId = ref('');
const projectId = ref('');
const viewMode = ref<'plan' | 'self' | 'missing-plan' | 'missing-self' | 'auto-review'>('plan');
const loading = ref(false);
const summarizing = ref(false);
const reminding = ref('');
const options = ref<{ departments: any[]; projects: any[] }>({ departments: [], projects: [] });
const rows = ref<any[]>([]);
const summary = ref<any>(null);
const missingPlanUsers = ref<any[]>([]);
const missingSelfUsers = ref<any[]>([]);
const selectedIds = ref<string[]>([]);
const aiResult = ref<any>(null);
const auto = reactive({ enabled: false, delayMinutes: 30 as 30 | 60, autoDecompose: true });
const autoLogs = ref<any[]>([]);
const logsLoading = ref(false);
let autoTimer: any = null;

function fmtTime(v: string) {
  return v ? String(v).slice(0, 19).replace('T', ' ') : '';
}

async function loadAuto() {
  try {
    const r = await aiMgmtApi.pbcAutoReview();
    auto.enabled = !!r?.enabled;
    auto.delayMinutes = Number(r?.delayMinutes) === 60 ? 60 : 30;
    auto.autoDecompose = r?.autoDecompose !== false;
  } catch {
    /* ignore */
  }
}

function saveAuto() {
  clearTimeout(autoTimer);
  autoTimer = setTimeout(async () => {
    try {
      const r = await aiMgmtApi.pbcAutoReviewSave({
        enabled: auto.enabled,
        delayMinutes: auto.delayMinutes,
        autoDecompose: auto.autoDecompose,
      });
      auto.enabled = !!r?.enabled;
      auto.delayMinutes = Number(r?.delayMinutes) === 60 ? 60 : 30;
      auto.autoDecompose = r?.autoDecompose !== false;
      ElMessage.success('自动代审设置已保存');
    } catch (e: any) {
      ElMessage.error(e?.response?.data?.message || '保存失败');
    }
  }, 300);
}

async function loadLogs() {
  logsLoading.value = true;
  try {
    const r = await aiMgmtApi.pbcAutoReviewLogs(month.value);
    autoLogs.value = r?.logs || [];
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '记录加载失败');
  } finally {
    logsLoading.value = false;
  }
}

function onViewModeChange() {
  if (viewMode.value === 'auto-review') {
    loadAuto();
    loadLogs();
  }
}

const tableRows = computed(() => {
  if (viewMode.value === 'missing-plan') {
    const ids = new Set(missingPlanUsers.value.map((u) => u.userId));
    return rows.value.filter((r) => ids.has(r.userId));
  }
  if (viewMode.value === 'missing-self') {
    const ids = new Set(missingSelfUsers.value.map((u) => u.userId));
    return rows.value.filter((r) => ids.has(r.userId));
  }
  return rows.value;
});

function onScopeChange() {
  departmentId.value = '';
  projectId.value = '';
}

function planTag(s: string) {
  if (s === 'APPROVED' || s === 'SUBMITTED') return 'success';
  if (s === 'REJECTED') return 'danger';
  return 'info';
}
function selfTag(s: string) {
  if (s === 'LEADER_DONE') return 'success';
  if (s === 'SELF_DONE') return 'warning';
  return 'info';
}

function filterPayload() {
  return {
    month: month.value,
    departmentId: scope.value === 'department' ? departmentId.value || null : null,
    projectId: scope.value === 'project' ? projectId.value || null : null,
  };
}

async function loadOptions() {
  try {
    const r = await aiMgmtApi.pbcOptions();
    options.value = { departments: r?.departments || [], projects: r?.projects || [] };
    if (r?.month) month.value = r.month;
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '选项加载失败');
  }
}

async function loadOverview() {
  if (scope.value === 'department' && !departmentId.value) {
    ElMessage.warning('请选择部门');
    return;
  }
  if (scope.value === 'project' && !projectId.value) {
    ElMessage.warning('请选择项目');
    return;
  }
  loading.value = true;
  try {
    const r = await aiMgmtApi.pbcOverview(filterPayload());
    rows.value = r?.rows || [];
    summary.value = r?.summary || null;
    missingPlanUsers.value = r?.missingPlanUsers || [];
    missingSelfUsers.value = r?.missingSelfUsers || [];
    selectedIds.value = [];
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '加载失败');
  } finally {
    loading.value = false;
  }
}

function onSel(list: any[]) {
  selectedIds.value = list.map((x) => x.userId);
}

async function runAiSummary() {
  summarizing.value = true;
  try {
    const r = await aiMgmtApi.pbcAiSummary({
      ...filterPayload(),
      focus: viewMode.value.startsWith('missing-self') || viewMode.value === 'self' ? 'self' : 'both',
    });
    aiResult.value = r;
    ElMessage.success('AI 总结已生成');
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '总结失败');
  } finally {
    summarizing.value = false;
  }
}

async function remind(kind: 'plan' | 'self', autoMissing: boolean) {
  const label = kind === 'plan' ? '催填写' : '催自评';
  try {
    await ElMessageBox.confirm(
      autoMissing
        ? `将按当前筛选范围，钉钉私聊${label}所有未完成成员，确定？`
        : `将钉钉私聊${label}所选 ${selectedIds.value.length} 人，确定？`,
      label,
      { type: 'warning' },
    );
  } catch {
    return;
  }
  reminding.value = kind;
  try {
    const r = await aiMgmtApi.pbcRemind({
      ...filterPayload(),
      kind,
      autoMissing,
      userIds: autoMissing ? undefined : selectedIds.value,
    });
    ElMessage.success(r?.message || `已发送 ${r?.sent ?? 0}`);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '催办失败');
  } finally {
    reminding.value = '';
  }
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text || '');
    ElMessage.success('已复制');
  } catch {
    ElMessage.warning('复制失败，请手动选择');
  }
}

onMounted(async () => {
  await loadOptions();
  await loadOverview();
  await loadAuto();
});

defineExpose({
  reload: () => {
    if (viewMode.value === 'auto-review') {
      loadAuto();
      loadLogs();
    } else loadOverview();
  },
});
</script>

<style scoped>
.tip {
  margin-bottom: 12px;
  line-height: 1.5;
}
.auto-box {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.auto-card {
  border: 1px solid #e8eef6;
  border-radius: 12px;
  padding: 14px;
  background: #fff;
}
.auto-title {
  font-weight: 700;
  margin-bottom: 10px;
}
.auto-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
  font-size: 13px;
}
.auto-hint {
  font-size: 12px;
  line-height: 1.5;
}
.filters {
  margin-bottom: 8px;
}
.stats {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.view-mode {
  margin-bottom: 10px;
}
.table {
  width: 100%;
}
.summary-card {
  margin-top: 16px;
}
.sum-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.md {
  white-space: pre-wrap;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.55;
  margin: 0;
}
.push-box {
  margin-top: 12px;
}
.mt {
  margin-top: 8px;
}
.muted {
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
</style>
