<template>
  <div class="page">
    <div class="page-title">
      AI管理工作台
      <el-button text type="primary" :loading="loading" @click="reload">刷新</el-button>
    </div>

    <el-tabs v-model="tab" @tab-change="onTabChange">
      <!-- ========== AI 综合评估（员工/项目/部门整页报告 · 月/周） ========== -->
      <el-tab-pane label="AI综合评估" name="scores">
        <div class="page-card">
          <AiScoreAdminPanel />
        </div>
      </el-tab-pane>

      <!-- ========== AI 排期管理 ========== -->
      <el-tab-pane label="AI排期管理" name="schedule">
        <div class="page-card">
          <AiScheduleAdminPanel ref="schedulePanelRef" />
        </div>
      </el-tab-pane>

      <!-- ========== AI 任务管理 ========== -->
      <el-tab-pane label="AI 任务管理" name="tasks">
        <div class="page-card">
          <AiTaskGapPanel @preview-tasks="onGapPreviewTasks" />
          <el-divider content-position="left">排期 + PBC 分解</el-divider>
          <div class="muted tip">
            结合项目<strong>排期/内容</strong>与成员本月<strong>PBC（个人业务承诺）</strong>，AI 一键拆成可执行任务并指派。
            支持按项目批量、按部门、或全员相关项目；确认后写入各项目任务看板。
          </div>

          <el-form label-position="top" class="td-form">
            <el-form-item label="分解范围">
              <el-radio-group v-model="td.mode" @change="onTdModeChange">
                <el-radio-button value="project">按项目</el-radio-button>
                <el-radio-button value="department">按部门</el-radio-button>
                <el-radio-button value="all">全员相关项目</el-radio-button>
              </el-radio-group>
            </el-form-item>

            <el-form-item label="PBC 月份">
              <el-date-picker v-model="td.month" type="month" value-format="YYYY-MM" style="width: 160px" />
            </el-form-item>

            <el-form-item v-if="td.mode === 'project'" label="选择项目（可多选）">
              <el-select
                v-model="td.projectIds"
                multiple
                filterable
                collapse-tags
                collapse-tags-tooltip
                placeholder="选择要分解的项目"
                class="full"
              >
                <el-option
                  v-for="p in tdOptions.projects"
                  :key="p.id"
                  :label="`${p.name}（排期${p.scheduleCount} · 成员${p.memberCount}）`"
                  :value="p.id"
                />
              </el-select>
            </el-form-item>

            <el-form-item v-if="td.mode === 'department'" label="选择部门">
              <el-select v-model="td.departmentId" filterable placeholder="选择部门" class="full">
                <el-option
                  v-for="d in tdOptions.departments"
                  :key="d.id"
                  :label="`${d.name}（${d.memberCount}人）`"
                  :value="d.id"
                />
              </el-select>
            </el-form-item>

            <el-form-item label="补充要点（可选）">
              <el-input
                v-model="td.notes"
                type="textarea"
                :rows="3"
                maxlength="4000"
                show-word-limit
                placeholder="可补充本月重点（如上线节点、跨项目依赖），会与排期、PBC 一并交给 AI"
              />
            </el-form-item>

            <el-form-item label="额外要求（可选）">
              <el-input
                v-model="td.extraHint"
                type="textarea"
                :rows="2"
                maxlength="1000"
                show-word-limit
                placeholder="例如：优先拆近两周可完成的任务；测试同学多承担联调验收"
              />
            </el-form-item>

            <div class="td-actions">
              <el-button type="primary" :loading="tdPreviewing" @click="runTdPreview">AI 一键分解（预览）</el-button>
              <el-button
                type="success"
                :disabled="!tdTasks.length"
                :loading="tdCommitting"
                @click="runTdCommit"
              >确认创建并指派（{{ tdTasks.length }}）</el-button>
              <el-button text :disabled="!tdTasks.length" @click="tdTasks = []">清空预览</el-button>
            </div>
          </el-form>

          <div v-if="tdMeta" class="td-meta muted">
            {{ tdMeta.month }} · 覆盖 {{ tdMeta.projectCount }} 个项目 · 生成 {{ tdMeta.taskCount }} 条任务
            <span v-if="tdMeta.degradedCount">· 其中 {{ tdMeta.degradedCount }} 个项目 AI 降级为排期+PBC 兜底</span>
          </div>

          <el-table
            v-if="tdTasks.length"
            :data="tdTasks"
            size="small"
            class="td-table"
            max-height="520"
            empty-text="暂无预览任务"
          >
            <el-table-column label="项目" prop="projectName" min-width="140" show-overflow-tooltip />
            <el-table-column label="负责人" min-width="130">
              <template #default="{ row }">
                <el-select
                  v-model="row.assigneeId"
                  size="small"
                  filterable
                  @change="(id: string) => onTdAssigneeChange(row, id)"
                >
                  <el-option
                    v-for="m in membersForProject(row.projectId)"
                    :key="m.id"
                    :label="m.name"
                    :value="m.id"
                  />
                </el-select>
              </template>
            </el-table-column>
            <el-table-column label="任务标题" min-width="200">
              <template #default="{ row }">
                <el-input v-model="row.title" size="small" />
              </template>
            </el-table-column>
            <el-table-column label="说明" min-width="200">
              <template #default="{ row }">
                <el-input v-model="row.description" size="small" />
              </template>
            </el-table-column>
            <el-table-column label="来源" min-width="120" show-overflow-tooltip>
              <template #default="{ row }">{{ row.fromPbc || row.fromPhase || '—' }}</template>
            </el-table-column>
            <el-table-column label="截止日" width="150">
              <template #default="{ row }">
                <el-date-picker
                  v-model="row.dueDate"
                  type="date"
                  value-format="YYYY-MM-DD"
                  size="small"
                  style="width: 130px"
                />
              </template>
            </el-table-column>
            <el-table-column label="优先级" width="110">
              <template #default="{ row }">
                <el-select v-model="row.priority" size="small">
                  <el-option label="低" value="LOW" />
                  <el-option label="中" value="MEDIUM" />
                  <el-option label="高" value="HIGH" />
                  <el-option label="紧急" value="URGENT" />
                </el-select>
              </template>
            </el-table-column>
            <el-table-column label="" width="70" fixed="right">
              <template #default="{ $index }">
                <el-button text type="danger" size="small" @click="tdTasks.splice($index, 1)">删</el-button>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>

      <!-- ========== AI 管理 PBC（填写/自评/催办） ========== -->
      <el-tab-pane label="AI管理PBC" name="pbc">
        <div class="page-card">
          <AiPbcAdminPanel ref="pbcPanelRef" />
        </div>
      </el-tab-pane>

      <!-- ========== AI 审核 PBC（即时一键代审 + 可选定时） ========== -->
      <el-tab-pane label="AI审核PBC" name="pbc-review">
        <div class="page-card">
          <AiPbcReviewPanel ref="pbcReviewPanelRef" />
        </div>
      </el-tab-pane>

      <!-- ========== AI 定时管理 ========== -->
      <el-tab-pane label="AI定时管理" name="jobs">
        <div class="page-card">
          <div class="muted tip">
            统一管理 AI/提醒类定时推送。改开关或时间后立即重注册调度（北京时间）。多点检查类任务用「检查窗口」。
          </div>
          <div v-loading="loading">
            <div v-for="job in jobs" :key="job.id" class="job-card" :class="{ readonly: !job.editable }">
              <div class="job-head">
                <div>
                  <div class="job-name">{{ job.name }}</div>
                  <div class="muted job-desc">{{ job.description }}</div>
                </div>
                <div class="job-actions">
                  <el-switch
                    v-if="job.editable"
                    :model-value="job.enabled"
                    :loading="savingId === job.id"
                    @change="(v: any) => patchJob(job, { enabled: !!v })"
                  />
                  <el-tag v-else size="small" type="info" effect="plain">只读汇总</el-tag>
                  <el-button
                    v-if="job.canRun"
                    size="small"
                    type="primary"
                    plain
                    :loading="runningId === job.id"
                    @click="runJob(job)"
                  >
                    立即执行
                  </el-button>
                </div>
              </div>

              <div v-if="job.editable" class="job-row">
                <template v-if="job.freq === 'window'">
                  <span class="muted">检查窗口</span>
                  <el-time-select v-model="draft[job.id].windowFrom" start="00:00" step="01:00" end="23:00" size="small" class="t-sel" />
                  <span>—</span>
                  <el-time-select v-model="draft[job.id].windowTo" start="00:00" step="01:00" end="23:00" size="small" class="t-sel" />
                  <span class="muted">每整点</span>
                </template>
                <template v-else>
                  <el-tag size="small" effect="plain">{{ freqLabel(job.freq) }}</el-tag>
                  <span v-if="job.freq === 'weekly'" class="muted">每周日</span>
                  <el-time-select
                    v-model="draft[job.id].time"
                    start="00:00"
                    step="00:05"
                    end="23:55"
                    size="small"
                    class="t-sel"
                  />
                </template>
                <el-button size="small" :loading="savingId === job.id" @click="saveSchedule(job)">保存时间</el-button>
                <el-dropdown v-if="presetsFor(job).length" @command="(p: any) => applyPreset(job, p)">
                  <el-button size="small">快捷设置</el-button>
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item v-for="p in presetsFor(job)" :key="p.label" :command="p">{{ p.label }}</el-dropdown-item>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
                <span v-if="job.next" class="muted">下次：{{ job.next }}</span>
              </div>

              <div v-if="job.id === 'work_rank' || job.id === 'pbc_chase_plan' || job.id === 'pbc_chase_self'" class="job-row">
                <span class="muted">发送群</span>
                <el-select
                  v-model="draft[job.id].groupIds"
                  multiple
                  filterable
                  collapse-tags
                  collapse-tags-tooltip
                  size="small"
                  placeholder="选择 AI 提醒群"
                  class="group-sel"
                >
                  <el-option
                    v-for="g in groupOptions"
                    :key="g.conversationId"
                    :label="g.alias ? `${g.alias}（${g.displayName}）` : g.displayName"
                    :value="g.conversationId"
                  />
                </el-select>
                <el-button size="small" :loading="savingId === job.id" @click="saveGroups(job)">保存群</el-button>
              </div>
              <div v-if="job.id === 'pbc_chase_plan' || job.id === 'pbc_chase_self'" class="job-row">
                <span class="muted">也可勾部门/项目（自动取其绑定群）</span>
                <el-select
                  v-model="draft[job.id].departmentIds"
                  multiple
                  filterable
                  collapse-tags
                  collapse-tags-tooltip
                  size="small"
                  placeholder="部门"
                  class="group-sel"
                >
                  <el-option
                    v-for="d in chaseDeptOptions"
                    :key="d.id"
                    :label="d.level === 2 ? `　${d.name}` : d.name"
                    :value="d.id"
                  />
                </el-select>
                <el-select
                  v-model="draft[job.id].projectIds"
                  multiple
                  filterable
                  collapse-tags
                  collapse-tags-tooltip
                  size="small"
                  placeholder="项目"
                  class="group-sel"
                >
                  <el-option v-for="p in chaseProjectOptions" :key="p.id" :label="p.name" :value="p.id" />
                </el-select>
                <el-button size="small" :loading="savingId === job.id" @click="saveChaseTargets(job)">保存范围</el-button>
              </div>

              <div v-if="job.id === 'project_digest' && job.meta" class="muted job-meta">
                已开启群发 {{ job.meta.enabledCount }} / 已绑群项目 {{ job.meta.boundCount }}（请到各项目「项目设置」修改）
              </div>
              <div class="muted job-meta">目标：{{ job.target }} · 配置来源 {{ job.source || '—' }}</div>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <!-- ========== AI 提醒群 ========== -->
      <el-tab-pane label="AI 提醒群" name="groups">
        <div class="page-card">
          <el-tabs v-model="groupsSubTab" class="groups-sub">
            <el-tab-pane label="AI部门群" name="dept">
              <AiDeptGroupsPanel ref="deptGroupsRef" />
            </el-tab-pane>
            <el-tab-pane label="全部提醒群" name="all">
              <div class="grp-toolbar">
                <div class="muted tip">
                  聚合项目绑定群、AI部门群、公司会议群、工时排名群，以及消息收件箱里已出现过的钉钉群；可新增纯提醒群并设别名。
                </div>
                <el-button type="primary" size="small" @click="openCreateGroup">新增提醒群</el-button>
              </div>
              <div class="grp-meta muted">共 {{ groups.length }} 个群</div>
              <el-table :data="groups" v-loading="loadingGroups" size="small" empty-text="暂无关联群" max-height="70vh">
                <el-table-column label="别名" width="160">
                  <template #default="{ row }">
                    <el-input
                      v-if="row.id"
                      :model-value="row.alias || ''"
                      size="small"
                      placeholder="设别名"
                      @change="(v: string) => saveAlias(row, v)"
                    />
                    <el-input
                      v-else
                      size="small"
                      placeholder="补别名后入库"
                      @change="(v: string) => upsertAlias(row, v)"
                    />
                  </template>
                </el-table-column>
                <el-table-column label="钉钉群名" min-width="160" prop="displayName" />
                <el-table-column label="来源" width="100">
                  <template #default="{ row }">{{ sourceLabel(row.source) }}</template>
                </el-table-column>
                <el-table-column label="关联" min-width="180">
                  <template #default="{ row }">
                    <span class="muted">{{ [...(row.projectNames || []), ...(row.departmentNames || [])].slice(0, 3).join('、') || '—' }}</span>
                  </template>
                </el-table-column>
                <el-table-column label="被引用" width="160">
                  <template #default="{ row }">
                    <el-tag v-for="u in row.usedBy || []" :key="u" size="small" effect="plain" class="used-tag">{{ u }}</el-tag>
                    <span v-if="!(row.usedBy || []).length" class="muted">—</span>
                  </template>
                </el-table-column>
                <el-table-column label="操作" width="90" fixed="right">
                  <template #default="{ row }">
                    <el-button v-if="row.id && row.source === 'manual'" size="small" text type="danger" @click="removeGroup(row)">
                      删除
                    </el-button>
                  </template>
                </el-table-column>
              </el-table>
            </el-tab-pane>
          </el-tabs>
        </div>
      </el-tab-pane>
    </el-tabs>

    <el-dialog v-model="createVisible" title="新增 AI 提醒群" width="min(92vw, 520px)" @closed="resetCreateForm">
      <el-form label-position="top" size="default">
        <el-form-item label="从已知群选择" required>
          <el-select
            v-model="createForm.conversationId"
            filterable
            clearable
            placeholder="搜索钉钉群名 / 别名（全量列表）"
            class="full"
            :loading="loadingGroups"
            @visible-change="(open: boolean) => open && loadGroups()"
            @change="onPickKnownGroup"
          >
            <el-option
              v-for="g in pickableGroups"
              :key="g.conversationId"
              :label="g.alias ? `${g.alias}（${g.displayName}）` : g.displayName"
              :value="g.conversationId"
            />
          </el-select>
          <div class="muted group-hint">列表与「AI 提醒群」页一致，打开下拉会实时刷新；已入库的群请直接改别名。</div>
        </el-form-item>
        <el-form-item label="或手动填写新群名验证">
          <div class="group-resolve">
            <el-input
              v-model="createForm.groupName"
              placeholder="填写钉钉群名称（与钉钉内一致）"
              clearable
              :disabled="!!createForm.conversationId && !createForm.manualMode"
            >
              <template #append>
                <el-button :loading="resolving" @click="resolveCreateGroup">验证并关联</el-button>
              </template>
            </el-input>
          </div>
          <div v-if="createForm.conversationId" class="muted group-hint">
            已关联：{{ createForm.groupName }}
            <el-link type="danger" :underline="false" @click="unlinkCreateGroup">取消关联</el-link>
          </div>
          <div v-else class="muted group-hint">列表里没有时，填写群名并验证；请确认 dws 账号已在该群</div>
        </el-form-item>
        <el-form-item label="别名（必填，口语化）" required>
          <el-input v-model="createForm.alias" placeholder="如：公司大群" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="createForm.note" type="textarea" :rows="2" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createVisible = false">取消</el-button>
        <el-button type="primary" :loading="creating" :disabled="!createForm.conversationId" @click="createGroup">
          保存
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiMgmtApi } from '../api';
import AiDeptGroupsPanel from '../components/AiDeptGroupsPanel.vue';
import AiPbcAdminPanel from '../components/AiPbcAdminPanel.vue';
import AiPbcReviewPanel from '../components/AiPbcReviewPanel.vue';
import AiScheduleAdminPanel from '../components/AiScheduleAdminPanel.vue';
import AiScoreAdminPanel from '../components/AiScoreAdminPanel.vue';
import AiTaskGapPanel from '../components/AiTaskGapPanel.vue';

function thisMonth() {
  const d = new Date();
  const m = `${d.getMonth() + 1}`.padStart(2, '0');
  return `${d.getFullYear()}-${m}`;
}

const tab = ref('scores');
const groupsSubTab = ref('dept');
const deptGroupsRef = ref<{ reload?: () => void } | null>(null);
const loading = ref(false);
const loadingGroups = ref(false);
const jobs = ref<any[]>([]);
const presets = ref<any[]>([]);
const groups = ref<any[]>([]);
const draft = reactive<Record<string, any>>({});
const savingId = ref('');
const runningId = ref('');

const createVisible = ref(false);
const creating = ref(false);
const resolving = ref(false);
const createForm = reactive({
  groupName: '',
  conversationId: '',
  alias: '',
  note: '',
  manualMode: false,
});

const groupOptions = computed(() => groups.value || []);
/** 新增时优先挑尚未入库（无 id）的群；已入库的仍可选以便确认 */
const pickableGroups = computed(() => groups.value || []);

// ---- AI 任务管理 ----
const tdOptions = reactive<{ departments: any[]; projects: any[] }>({ departments: [], projects: [] });
const tdProjectMembers = ref<Record<string, { id: string; name: string }[]>>({});
const td = reactive({
  mode: 'project' as 'project' | 'department' | 'all',
  projectIds: [] as string[],
  departmentId: '' as string,
  month: thisMonth(),
  notes: '',
  extraHint: '',
});
const tdTasks = ref<any[]>([]);
const tdMeta = ref<any>(null);
const tdPreviewing = ref(false);
const tdCommitting = ref(false);
const tdOptionsLoaded = ref(false);
const pbcPanelRef = ref<{ reload?: () => void } | null>(null);
const pbcReviewPanelRef = ref<{ reload?: () => void } | null>(null);
const schedulePanelRef = ref<{ reload?: () => void } | null>(null);

async function loadTdOptions() {
  try {
    const r = await aiMgmtApi.taskDecomposeOptions();
    tdOptions.departments = r?.departments || [];
    tdOptions.projects = r?.projects || [];
    if (r?.month) td.month = r.month;
    tdOptionsLoaded.value = true;
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '任务分解选项加载失败');
  }
}

function onTdModeChange() {
  tdTasks.value = [];
  tdMeta.value = null;
}

function membersForProject(projectId: string) {
  return tdProjectMembers.value[projectId] || [];
}

function onTdAssigneeChange(row: any, id: string) {
  const hit = membersForProject(row.projectId).find((m) => m.id === id);
  if (hit) {
    row.assigneeId = hit.id;
    row.assigneeName = hit.name;
  }
}

/** 缺口扫描「AI 补任务」把预览灌进下方排期+PBC 分解表 */
function onGapPreviewTasks(payload: { tasks: any[]; membersByProject: Record<string, any[]> }) {
  tdTasks.value = payload.tasks || [];
  tdProjectMembers.value = payload.membersByProject || {};
  tdMeta.value = {
    month: td.month,
    projectCount: new Set(tdTasks.value.map((t) => t.projectId)).size,
    taskCount: tdTasks.value.length,
    degradedCount: 0,
  };
  if (tdTasks.value.length) {
    ElMessage.success(`缺口补任务预览 ${tdTasks.value.length} 条，请在下方确认创建`);
  }
}

function onTabChange(name: string | number) {
  const n = String(name);
  if (n === 'tasks' && !tdOptionsLoaded.value) loadTdOptions();
  if (n === 'schedule') schedulePanelRef.value?.reload?.();
  if (n === 'pbc-review') pbcReviewPanelRef.value?.reload?.();
  if (n === 'groups') {
    loadGroups();
    deptGroupsRef.value?.reload?.();
  }
  if (n === 'jobs') loadChaseOptions();
}

async function runTdPreview() {
  if (td.mode === 'project' && !td.projectIds.length) {
    ElMessage.warning('请先选择项目');
    return;
  }
  if (td.mode === 'department' && !td.departmentId) {
    ElMessage.warning('请先选择部门');
    return;
  }
  tdPreviewing.value = true;
  try {
    const r = await aiMgmtApi.taskDecomposePreview({
      mode: td.mode,
      projectIds: td.mode === 'project' ? td.projectIds : undefined,
      departmentId: td.mode === 'department' ? td.departmentId : undefined,
      month: td.month,
      notes: td.notes,
      extraHint: td.extraHint,
    });
    tdTasks.value = Array.isArray(r?.tasks) ? r.tasks : [];
    const mem: Record<string, { id: string; name: string }[]> = {};
    for (const p of r?.projects || []) {
      mem[p.id] = Array.isArray(p.members) ? p.members : [];
    }
    tdProjectMembers.value = mem;
    tdMeta.value = {
      month: r?.month || td.month,
      projectCount: r?.projectCount ?? 0,
      taskCount: r?.taskCount ?? tdTasks.value.length,
      degradedCount: r?.degradedCount ?? 0,
    };
    if (!tdTasks.value.length) {
      ElMessage.warning('没有生成任务，请确认项目有在职成员，并尽量完善排期或成员 PBC');
    } else {
      ElMessage.success(`已生成 ${tdTasks.value.length} 条预览任务，确认无误后点击创建`);
    }
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || 'AI 分解失败');
  } finally {
    tdPreviewing.value = false;
  }
}

async function runTdCommit() {
  if (!tdTasks.value.length) return;
  try {
    await ElMessageBox.confirm(
      `将创建 ${tdTasks.value.length} 条任务并指派给对应成员，确定继续？`,
      '确认创建任务',
      { type: 'warning' },
    );
  } catch {
    return;
  }
  tdCommitting.value = true;
  try {
    const r = await aiMgmtApi.taskDecomposeCommit({ tasks: tdTasks.value });
    ElMessage.success(`已创建 ${r?.created ?? 0} 条任务`);
    tdTasks.value = [];
    tdMeta.value = null;
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '创建失败');
  } finally {
    tdCommitting.value = false;
  }
}

function freqLabel(f: string) {
  return f === 'weekly' ? '按周' : f === 'monthly' ? '按月' : f === 'window' ? '检查窗口' : '按日';
}
function sourceLabel(s: string) {
  return (
    ({
      manual: '手工登记',
      project: '项目',
      department: 'AI部门群',
      work_rank: '工时排名',
      inbox: '群消息',
      company: '公司会议',
    } as any)[s] ||
    s ||
    '—'
  );
}
function presetsFor(job: any) {
  if (job.freq === 'window') return (presets.value || []).filter((p) => p.freq === 'window');
  if (job.freq === 'weekly') return (presets.value || []).filter((p) => p.freq === 'weekly' || p.freq === 'daily');
  return (presets.value || []).filter((p) => p.freq === 'daily');
}

const chaseDeptOptions = ref<any[]>([]);
const chaseProjectOptions = ref<any[]>([]);

async function loadChaseOptions() {
  try {
    const r = await aiMgmtApi.pbcOptions();
    chaseDeptOptions.value = r?.departments || [];
    chaseProjectOptions.value = r?.projects || [];
  } catch {
    /* ignore */
  }
}

function syncDraft() {
  for (const job of jobs.value) {
    draft[job.id] = {
      time: job.time || '20:00',
      windowFrom: job.windowFrom || '08:00',
      windowTo: job.windowTo || '21:00',
      groupIds: [...(job.groupIds || [])],
      departmentIds: [...(job.departmentIds || [])],
      projectIds: [...(job.projectIds || [])],
    };
  }
}

async function loadJobs() {
  loading.value = true;
  try {
    const r = await aiMgmtApi.jobs();
    jobs.value = r?.jobs || [];
    presets.value = r?.presets || [];
    syncDraft();
  } catch {
    ElMessage.error('AI定时管理加载失败');
  } finally {
    loading.value = false;
  }
}

async function loadGroups() {
  loadingGroups.value = true;
  try {
    const r = await aiMgmtApi.groups();
    groups.value = r?.groups || [];
  } catch {
    ElMessage.error('提醒群加载失败');
  } finally {
    loadingGroups.value = false;
  }
}

async function reload() {
  const ops = [loadJobs(), loadGroups(), loadChaseOptions()];
  if (tab.value === 'tasks') ops.push(loadTdOptions());
  if (tab.value === 'pbc') pbcPanelRef.value?.reload?.();
  if (tab.value === 'pbc-review') pbcReviewPanelRef.value?.reload?.();
  if (tab.value === 'groups') deptGroupsRef.value?.reload?.();
  await Promise.all(ops);
}

async function patchJob(job: any, patch: any) {
  savingId.value = job.id;
  try {
    const r = await aiMgmtApi.updateJob(job.id, patch);
    jobs.value = r?.jobs || jobs.value;
    syncDraft();
    ElMessage.success('已保存');
  } finally {
    savingId.value = '';
  }
}

async function saveSchedule(job: any) {
  const d = draft[job.id] || {};
  if (job.freq === 'window') {
    await patchJob(job, { windowFrom: d.windowFrom, windowTo: d.windowTo });
  } else {
    await patchJob(job, { time: d.time });
  }
}

async function saveGroups(job: any) {
  await patchJob(job, { groupIds: draft[job.id]?.groupIds || [] });
}

async function saveChaseTargets(job: any) {
  const d = draft[job.id] || {};
  await patchJob(job, {
    groupIds: d.groupIds || [],
    departmentIds: d.departmentIds || [],
    projectIds: d.projectIds || [],
  });
}

async function applyPreset(job: any, p: any) {
  if (p.freq === 'window') {
    draft[job.id].windowFrom = p.windowFrom;
    draft[job.id].windowTo = p.windowTo;
    await patchJob(job, { windowFrom: p.windowFrom, windowTo: p.windowTo });
  } else {
    draft[job.id].time = p.time;
    await patchJob(job, { time: p.time });
  }
}

async function runJob(job: any) {
  try {
    await ElMessageBox.confirm(`立即执行「${job.name}」？`, '立即执行', { type: 'warning' });
  } catch {
    return;
  }
  runningId.value = job.id;
  try {
    await aiMgmtApi.runJob(job.id);
    ElMessage.success('已触发执行');
  } finally {
    runningId.value = '';
  }
}

function resetCreateForm() {
  createForm.groupName = '';
  createForm.conversationId = '';
  createForm.alias = '';
  createForm.note = '';
  createForm.manualMode = false;
}

function openCreateGroup() {
  resetCreateForm();
  createVisible.value = true;
  loadGroups();
}

function unlinkCreateGroup() {
  createForm.conversationId = '';
  createForm.manualMode = true;
}

function onPickKnownGroup(cid: string) {
  createForm.manualMode = false;
  if (!cid) {
    createForm.groupName = '';
    return;
  }
  const g = groups.value.find((x) => x.conversationId === cid);
  createForm.groupName = g?.displayName || g?.alias || cid;
  if (g?.alias && !createForm.alias) createForm.alias = g.alias;
}

async function resolveCreateGroup() {
  const name = createForm.groupName.trim();
  if (!name) {
    ElMessage.warning('请先填写钉钉群名称');
    return;
  }
  resolving.value = true;
  createForm.manualMode = true;
  try {
    const r = await aiMgmtApi.resolveGroup(name);
    createForm.conversationId = r.conversationId;
    createForm.groupName = r.name || name;
    ElMessage.success(`已关联钉钉群：${createForm.groupName}`);
  } catch (e: any) {
    createForm.conversationId = '';
    ElMessage.error(e?.response?.data?.message || '群校验失败');
  } finally {
    resolving.value = false;
  }
}

async function createGroup() {
  if (!createForm.conversationId) {
    ElMessage.warning('请先从列表选择，或验证并关联钉钉群');
    return;
  }
  if (!createForm.alias.trim()) {
    ElMessage.warning('请填写别名');
    return;
  }
  const existed = groups.value.find((g) => g.conversationId === createForm.conversationId && g.id);
  creating.value = true;
  try {
    if (existed?.id) {
      await aiMgmtApi.updateGroup(existed.id, { alias: createForm.alias.trim(), note: createForm.note.trim() || null });
      ElMessage.success('该群已在库中，已更新别名');
    } else {
      await aiMgmtApi.createGroup({
        conversationId: createForm.conversationId,
        groupName: createForm.groupName.trim(),
        alias: createForm.alias.trim(),
        note: createForm.note.trim() || undefined,
      });
      ElMessage.success('已新增提醒群');
    }
    createVisible.value = false;
    await loadGroups();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '保存失败');
  } finally {
    creating.value = false;
  }
}

async function saveAlias(row: any, alias: string) {
  const v = String(alias || '').trim();
  if (!v || !row.id) return;
  await aiMgmtApi.updateGroup(row.id, { alias: v });
  ElMessage.success('别名已更新');
  await loadGroups();
}

async function upsertAlias(row: any, alias: string) {
  const v = String(alias || '').trim();
  if (!v) return;
  await aiMgmtApi.upsertAlias({
    conversationId: row.conversationId,
    alias: v,
    displayName: row.displayName,
  });
  ElMessage.success('别名已登记');
  await loadGroups();
}

async function removeGroup(row: any) {
  try {
    await ElMessageBox.confirm(`删除提醒群登记「${row.alias}」？不会解除项目绑定。`, '删除', { type: 'warning' });
  } catch {
    return;
  }
  await aiMgmtApi.deleteGroup(row.id);
  ElMessage.success('已删除');
  await loadGroups();
}

onMounted(() => {
  reload();
  loadTdOptions();
});
</script>

<style scoped>
.tip {
  margin-bottom: 12px;
  font-size: 13px;
  line-height: 1.6;
}
.td-form {
  max-width: 920px;
}
.td-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.td-meta {
  margin-bottom: 10px;
  font-size: 13px;
}
.td-table {
  width: 100%;
}
.job-card {
  border: 1px solid #e8eef6;
  border-radius: 10px;
  padding: 14px;
  margin-bottom: 10px;
  background: #fff;
}
.job-card.readonly {
  background: #fafbfd;
}
.job-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
}
.job-name {
  font-weight: 600;
  font-size: 14px;
}
.job-desc {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.5;
}
.job-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}
.job-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 10px;
}
.job-meta {
  margin-top: 8px;
  font-size: 12px;
}
.t-sel {
  width: 110px;
}
.group-sel {
  min-width: 240px;
  max-width: 480px;
  flex: 1;
}
.full {
  width: 100%;
}
.grp-meta {
  margin: 0 0 8px;
  font-size: 12px;
}
.grp-toolbar {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
  margin-bottom: 12px;
}
.used-tag {
  margin-right: 4px;
}
.group-resolve {
  width: 100%;
}
.group-hint {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.5;
}
</style>
