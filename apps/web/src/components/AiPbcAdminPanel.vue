<template>
  <div class="pbc-admin">
    <div class="muted tip">
      按月底查看 PBC <strong>填写</strong>与<strong>自评</strong>情况。催办默认发到部门群 / 项目群 / AI 提醒群（可改文案）；
      也可在「AI定时管理」开启定时催填写、催自评。计划审批请到「AI审核PBC」。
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
        <el-select v-model="departmentId" filterable clearable placeholder="选择部门" style="width: 220px">
          <el-option
            v-for="d in options.departments"
            :key="d.id"
            :label="deptLabel(d)"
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
      <el-button type="warning" @click="openRemind('plan')">催填写（发群）</el-button>
      <el-button type="warning" plain @click="openRemind('self')">催自评（发群）</el-button>
      <el-button
        :disabled="!selectedIds.length"
        @click="openRemind(viewMode === 'self' || viewMode === 'missing-self' ? 'self' : 'plan', false)"
      >催所选（{{ selectedIds.length }}）</el-button>
    </div>

    <el-radio-group v-model="viewMode" size="small" class="view-mode">
      <el-radio-button value="plan">填写人员视图</el-radio-button>
      <el-radio-button value="self">自评视图</el-radio-button>
      <el-radio-button value="missing-plan">未填写名单</el-radio-button>
      <el-radio-button value="missing-self">待自评名单</el-radio-button>
    </el-radio-group>

    <el-table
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
    </el-card>

    <!-- 催办对话框：选群 + 可改模板 + 可选定时 -->
    <el-dialog
      v-model="remindVisible"
      :title="remindKind === 'plan' ? '催填写（发群）' : '催自评（发群）'"
      width="min(96vw, 640px)"
      destroy-on-close
    >
      <el-form label-position="top">
        <el-form-item label="发送到部门（自动取其 AI部门群）">
          <el-select
            v-model="remindForm.departmentIds"
            multiple
            filterable
            collapse-tags
            collapse-tags-tooltip
            class="full"
            placeholder="可多选一级/二级部门"
          >
            <el-option
              v-for="d in options.departments"
              :key="d.id"
              :label="deptLabel(d)"
              :value="d.id"
              :disabled="!d.conversationId"
            >
              <span>{{ deptLabel(d) }}</span>
              <span class="muted opt-right">{{ d.conversationId ? d.groupName || '已绑群' : '未绑群' }}</span>
            </el-option>
          </el-select>
        </el-form-item>
        <el-form-item label="发送到项目（取其项目绑定群）">
          <el-select
            v-model="remindForm.projectIds"
            multiple
            filterable
            collapse-tags
            collapse-tags-tooltip
            class="full"
            placeholder="可多选项目"
          >
            <el-option
              v-for="p in options.projects"
              :key="p.id"
              :label="p.name"
              :value="p.id"
              :disabled="!p.conversationId"
            >
              <span>{{ p.name }}</span>
              <span class="muted opt-right">{{ p.conversationId ? p.groupName || '已绑群' : '未绑群' }}</span>
            </el-option>
          </el-select>
        </el-form-item>
        <el-form-item label="或直接选 AI 提醒群">
          <el-select
            v-model="remindForm.conversationIds"
            multiple
            filterable
            collapse-tags
            collapse-tags-tooltip
            class="full"
            placeholder="选择提醒群"
            :loading="loadingGroups"
            @visible-change="(o: boolean) => o && loadGroups()"
          >
            <el-option
              v-for="g in groups"
              :key="g.conversationId"
              :label="g.alias ? `${g.alias}（${g.displayName}）` : g.displayName"
              :value="g.conversationId"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="发送方式">
          <el-radio-group v-model="remindForm.channel">
            <el-radio-button value="group">只发群</el-radio-button>
            <el-radio-button value="dm">只私聊</el-radio-button>
            <el-radio-button value="both">群 + 私聊</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="催办文案（可改；点「生成草稿」先出一版）">
          <el-input v-model="remindForm.content" type="textarea" :rows="7" placeholder="点击下方生成草稿" />
          <div class="draft-acts">
            <el-button size="small" :loading="drafting" @click="genDraft">生成草稿</el-button>
            <span class="muted">可用占位：&#123;&#123;month&#125;&#125; &#123;&#123;scope&#125;&#125; &#123;&#123;names&#125;&#125; &#123;&#123;filled&#125;&#125;</span>
          </div>
        </el-form-item>
        <el-form-item label="定时催办（可选）">
          <div class="sched">
            <el-switch v-model="remindForm.scheduleEnabled" />
            <span class="muted">每天</span>
            <el-time-select
              v-model="remindForm.scheduleTime"
              start="08:00"
              step="00:30"
              end="21:00"
              size="small"
              style="width: 110px"
            />
            <el-button size="small" :loading="savingSchedule" @click="saveSchedule">保存定时</el-button>
            <span v-if="chaseNext" class="muted">下次：{{ chaseNext }}</span>
          </div>
          <div class="muted sched-tip">开启后按上方所选部门/项目/群，每天自动发当前未完成名单（模板用当前文案，空则系统生成）。</div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="remindVisible = false">取消</el-button>
        <el-button type="primary" :loading="reminding" @click="submitRemind">立即发送</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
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
const viewMode = ref<'plan' | 'self' | 'missing-plan' | 'missing-self'>('plan');
const loading = ref(false);
const summarizing = ref(false);
const reminding = ref(false);
const drafting = ref(false);
const savingSchedule = ref(false);
const loadingGroups = ref(false);
const options = ref<{ departments: any[]; projects: any[] }>({ departments: [], projects: [] });
const groups = ref<any[]>([]);
const rows = ref<any[]>([]);
const summary = ref<any>(null);
const missingPlanUsers = ref<any[]>([]);
const missingSelfUsers = ref<any[]>([]);
const selectedIds = ref<string[]>([]);
const aiResult = ref<any>(null);

const remindVisible = ref(false);
const remindKind = ref<'plan' | 'self'>('plan');
const remindAutoMissing = ref(true);
const chaseNext = ref<string | null>(null);
const remindForm = reactive({
  departmentIds: [] as string[],
  projectIds: [] as string[],
  conversationIds: [] as string[],
  channel: 'group' as 'group' | 'dm' | 'both',
  content: '',
  scheduleEnabled: false,
  scheduleTime: '10:00',
});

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

function deptLabel(d: any) {
  const prefix = d.level === 2 ? '　' : '';
  const tag = d.level === 2 ? '二级' : '一级';
  return `${prefix}${d.name}（${tag}·${d.memberCount ?? 0}）`;
}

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

async function loadGroups() {
  loadingGroups.value = true;
  try {
    const r = await aiMgmtApi.groups();
    groups.value = r?.groups || [];
  } catch {
    /* ignore */
  } finally {
    loadingGroups.value = false;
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

async function openRemind(kind: 'plan' | 'self', autoMissing = true) {
  remindKind.value = kind;
  remindAutoMissing.value = autoMissing;
  remindForm.channel = 'group';
  remindForm.content = '';
  remindForm.departmentIds = scope.value === 'department' && departmentId.value ? [departmentId.value] : [];
  remindForm.projectIds = scope.value === 'project' && projectId.value ? [projectId.value] : [];
  remindForm.conversationIds = [];
  remindVisible.value = true;
  await Promise.all([loadGroups(), loadChase()]);
  await genDraft();
}

async function loadChase() {
  try {
    const r = await aiMgmtApi.pbcChase(remindKind.value);
    remindForm.scheduleEnabled = !!r?.enabled;
    remindForm.scheduleTime = r?.time || '10:00';
    chaseNext.value = r?.next || null;
    if (r?.departmentIds?.length && !remindForm.departmentIds.length) {
      remindForm.departmentIds = [...r.departmentIds];
    }
    if (r?.projectIds?.length && !remindForm.projectIds.length) {
      remindForm.projectIds = [...r.projectIds];
    }
    if (r?.conversationIds?.length && !remindForm.conversationIds.length) {
      remindForm.conversationIds = [...r.conversationIds];
    }
    if (r?.template && !remindForm.content) remindForm.content = r.template;
  } catch {
    /* ignore */
  }
}

async function genDraft() {
  drafting.value = true;
  try {
    const r = await aiMgmtApi.pbcRemindDraft({
      month: month.value,
      kind: remindKind.value,
      departmentIds: remindForm.departmentIds,
      projectIds: remindForm.projectIds,
      conversationIds: remindForm.conversationIds,
      autoMissing: remindAutoMissing.value,
      userIds: remindAutoMissing.value ? undefined : selectedIds.value,
      departmentId: filterPayload().departmentId,
      projectId: filterPayload().projectId,
    });
    remindForm.content = r?.content || '';
    if (r?.unboundDepts?.length || r?.unboundProjects?.length) {
      ElMessage.warning(
        `未绑群：部门 ${r.unboundDepts?.join('、') || '无'}；项目 ${r.unboundProjects?.join('、') || '无'}（可到 AI部门群 / 项目设置绑定）`,
      );
    } else if (!(r?.stats?.missing > 0)) {
      ElMessage.info('当前范围无需催办');
    }
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '生成草稿失败');
  } finally {
    drafting.value = false;
  }
}

async function saveSchedule() {
  savingSchedule.value = true;
  try {
    const r = await aiMgmtApi.pbcChaseSave(remindKind.value, {
      enabled: remindForm.scheduleEnabled,
      time: remindForm.scheduleTime,
      departmentIds: remindForm.departmentIds,
      projectIds: remindForm.projectIds,
      conversationIds: remindForm.conversationIds,
      template: remindForm.content || null,
    });
    chaseNext.value = r?.next || null;
    ElMessage.success(remindForm.scheduleEnabled ? '已开启定时催办' : '已关闭定时催办');
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '保存定时失败');
  } finally {
    savingSchedule.value = false;
  }
}

async function submitRemind() {
  if (!remindForm.content.trim()) {
    ElMessage.warning('请先生成或填写催办文案');
    return;
  }
  if (
    remindForm.channel !== 'dm' &&
    !remindForm.departmentIds.length &&
    !remindForm.projectIds.length &&
    !remindForm.conversationIds.length
  ) {
    ElMessage.warning('请选择要发送的部门 / 项目 / 提醒群');
    return;
  }
  reminding.value = true;
  try {
    const r = await aiMgmtApi.pbcRemind({
      month: month.value,
      kind: remindKind.value,
      departmentIds: remindForm.departmentIds,
      projectIds: remindForm.projectIds,
      conversationIds: remindForm.conversationIds,
      autoMissing: remindAutoMissing.value,
      userIds: remindAutoMissing.value ? undefined : selectedIds.value,
      content: remindForm.content,
      channel: remindForm.channel,
    });
    ElMessage.success(r?.message || '已发送');
    remindVisible.value = false;
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '催办失败');
  } finally {
    reminding.value = false;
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
});

defineExpose({
  reload: () => loadOverview(),
});
</script>

<style scoped>
.tip {
  margin-bottom: 12px;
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
.full {
  width: 100%;
}
.draft-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  margin-top: 8px;
}
.sched {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.sched-tip {
  margin-top: 6px;
  font-size: 12px;
}
.opt-right {
  float: right;
  font-size: 12px;
}
.muted {
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
</style>
