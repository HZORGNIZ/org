<template>
  <div class="gap-panel">
    <el-tabs v-model="sub" type="card">
      <!-- 缺口扫描 -->
      <el-tab-pane label="任务缺口" name="gaps">
        <div class="muted tip">按项目或部门找出开放任务偏少/为空的对象，可一键 AI 补任务，或发群提醒（模板可改，类似 PBC 催办）。</div>
        <div class="bar">
          <el-radio-group v-model="scope" size="small" @change="loadGaps">
            <el-radio-button value="project">按项目</el-radio-button>
            <el-radio-button value="department">按部门</el-radio-button>
          </el-radio-group>
          <span class="muted">阈值 ≤</span>
          <el-input-number v-model="threshold" :min="0" :max="50" size="small" @change="loadGaps" />
          <el-checkbox v-model="onlySparse" @change="loadGaps">只看缺口</el-checkbox>
          <el-input v-model="q" size="small" clearable placeholder="搜索" style="width: 160px" @keyup.enter="loadGaps" />
          <el-button size="small" type="primary" :loading="loading" @click="loadGaps">刷新</el-button>
        </div>
        <div v-if="summary" class="stats">
          <div class="stat"><b>{{ summary.total }}</b><span>总数</span></div>
          <div class="stat warn"><b>{{ summary.sparse }}</b><span>缺口</span></div>
          <div class="stat danger"><b>{{ summary.empty }}</b><span>空/无任务</span></div>
        </div>
        <div class="bar">
          <el-button size="small" type="success" :disabled="!selectedIds.length" :loading="decompLoading" @click="batchDecompose">
            对勾选项目 AI 补任务（{{ selectedIds.length }}）
          </el-button>
          <el-button size="small" type="warning" :disabled="!selectedIds.length" :loading="draftLoading" @click="openRemind">
            群提醒草稿
          </el-button>
        </div>
        <el-table
          v-loading="loading"
          :data="rows"
          size="small"
          @selection-change="onSel"
          empty-text="暂无缺口"
        >
          <el-table-column type="selection" width="42" />
          <el-table-column :label="scope === 'project' ? '项目' : '部门'" min-width="160">
            <template #default="{ row }">
              <a v-if="scope === 'project'" class="link" @click="$router.push('/projects/' + row.id)">{{ row.name }}</a>
              <b v-else>{{ row.name }}</b>
              <div class="muted tiny">{{ row.reason }}</div>
            </template>
          </el-table-column>
          <el-table-column v-if="scope === 'project'" label="负责人" prop="ownerName" width="90" />
          <el-table-column label="开放任务" prop="openTasks" width="90" sortable />
          <el-table-column label="状态" width="90">
            <template #default="{ row }">
              <el-tag v-if="row.level === 'empty'" size="small" type="danger">空</el-tag>
              <el-tag v-else-if="row.level === 'sparse'" size="small" type="warning">偏少</el-tag>
              <el-tag v-else size="small" type="success" effect="plain">正常</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="群" width="70">
            <template #default="{ row }">
              <el-tag v-if="row.hasGroup" size="small" type="success" effect="plain">已绑</el-tag>
              <span v-else class="muted">—</span>
            </template>
          </el-table-column>
        </el-table>
      </el-tab-pane>

      <!-- 自然语言布置 -->
      <el-tab-pane label="AI布置拆解" name="brief">
        <div class="muted tip">
          写一段话说明给哪些项目布置什么任务；AI 自动拆解。指派可选「项目负责人」或「项目全员」（预览里自己改选）。确认后写入任务看板。
        </div>
        <el-input
          v-model="brief"
          type="textarea"
          :rows="6"
          maxlength="6000"
          show-word-limit
          placeholder="例：给「红蛛平台」补联调与验收任务；「硬件仓」本周完成采购清单；「官网改版」推进首页视觉走查……"
        />
        <div class="bar" style="margin-top: 10px">
          <span class="muted">指派给</span>
          <el-radio-group v-model="assignMode" size="small">
            <el-radio-button value="owner">默认项目负责人</el-radio-button>
            <el-radio-button value="members">项目全员（自己选）</el-radio-button>
          </el-radio-group>
          <el-button type="primary" :loading="briefLoading" @click="runBrief">AI 拆解预览</el-button>
          <el-button type="success" :disabled="!briefTasks.length" :loading="commitLoading" @click="commitTasks">
            确认创建（{{ briefTasks.length }}）
          </el-button>
        </div>
        <el-table v-if="briefTasks.length" :data="briefTasks" size="small" class="mt" max-height="420">
          <el-table-column label="项目" prop="projectName" min-width="120" />
          <el-table-column label="指派给" min-width="140">
            <template #default="{ row }">
              <el-select
                v-model="row.assigneeId"
                size="small"
                filterable
                clearable
                :placeholder="assignMode === 'members' ? '请选择成员' : '负责人'"
                @change="(id: string) => syncName(row, id)"
              >
                <el-option
                  v-for="m in (membersByProject[row.projectId] || [])"
                  :key="m.id"
                  :label="m.name"
                  :value="m.id"
                />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column label="任务" min-width="180">
            <template #default="{ row }"><el-input v-model="row.title" size="small" /></template>
          </el-table-column>
          <el-table-column label="说明" min-width="160">
            <template #default="{ row }"><el-input v-model="row.description" size="small" /></template>
          </el-table-column>
          <el-table-column label="" width="60">
            <template #default="{ $index }">
              <el-button text type="danger" size="small" @click="briefTasks.splice($index, 1)">删</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div v-if="unmatched.length" class="muted mt">未匹配：{{ unmatched.join('、') }}</div>
      </el-tab-pane>

      <!-- 催办模板 -->
      <el-tab-pane label="催办模板" name="template">
        <div class="muted tip">占位符：&#123;&#123;scope&#125;&#125; &#123;&#123;names&#125;&#125; &#123;&#123;open&#125;&#125; &#123;&#123;threshold&#125;&#125;。发群时会套到部门/项目绑定群。</div>
        <el-input v-model="chase.template" type="textarea" :rows="8" />
        <div class="bar" style="margin-top: 10px">
          <span class="muted">默认阈值</span>
          <el-input-number v-model="chase.threshold" :min="0" :max="50" size="small" />
          <el-button size="small" type="primary" :loading="chaseSaving" @click="saveChase">保存模板</el-button>
        </div>
      </el-tab-pane>
    </el-tabs>

    <!-- 提醒草稿对话框 -->
    <el-dialog v-model="remindVisible" title="任务缺口群提醒" width="min(92vw, 640px)">
      <el-input v-model="remindContent" type="textarea" :rows="10" />
      <div class="muted tiny" style="margin-top: 8px">将发往 {{ remindConvs.length }} 个群</div>
      <template #footer>
        <el-button @click="remindVisible = false">取消</el-button>
        <el-button type="primary" :loading="remindSending" @click="sendRemind">发送到群</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { aiMgmtApi } from '../api';

const emit = defineEmits<{ (e: 'preview-tasks', payload: { tasks: any[]; membersByProject: Record<string, any[]> }): void }>();

const sub = ref('gaps');
const scope = ref<'project' | 'department'>('project');
const threshold = ref(3);
const onlySparse = ref(true);
const q = ref('');
const loading = ref(false);
const rows = ref<any[]>([]);
const summary = ref<any>(null);
const selected = ref<any[]>([]);
const selectedIds = ref<string[]>([]);

const decompLoading = ref(false);
const draftLoading = ref(false);
const remindVisible = ref(false);
const remindContent = ref('');
const remindConvs = ref<string[]>([]);
const remindSending = ref(false);

const brief = ref('');
/** owner=默认负责人；members=项目全员，预览里自己选 */
const assignMode = ref<'owner' | 'members'>('owner');
const briefLoading = ref(false);
const commitLoading = ref(false);
const briefTasks = ref<any[]>([]);
const membersByProject = ref<Record<string, Array<{ id: string; name: string }>>>({});
const unmatched = ref<string[]>([]);

const chase = reactive({ template: '', threshold: 3 });
const chaseSaving = ref(false);

function onSel(list: any[]) {
  selected.value = list;
  selectedIds.value = list.map((r) => r.id);
}

async function loadGaps() {
  loading.value = true;
  try {
    const data = await aiMgmtApi.taskGaps({
      scope: scope.value,
      threshold: threshold.value,
      onlySparse: onlySparse.value,
      q: q.value || undefined,
    });
    rows.value = data.rows || [];
    summary.value = data.summary || null;
  } catch {
    rows.value = [];
  } finally {
    loading.value = false;
  }
}

async function batchDecompose() {
  if (scope.value !== 'project') {
    // 部门：展开 projectIds
    const ids = [...new Set(selected.value.flatMap((r) => r.projectIds || []))];
    if (!ids.length) return ElMessage.warning('所选部门没有可补任务的关联项目');
    return runGapPreview(ids);
  }
  return runGapPreview(selectedIds.value);
}

async function runGapPreview(projectIds: string[]) {
  decompLoading.value = true;
  try {
    const data = await aiMgmtApi.taskGapPreview({ projectIds });
    const map: Record<string, any[]> = {};
    for (const p of data.projects || []) map[p.id] = p.members || [];
    emit('preview-tasks', { tasks: data.tasks || [], membersByProject: map });
    ElMessage.success(`已生成 ${data.tasks?.length || 0} 条预览，请到上方「排期+PBC分解」确认创建`);
  } finally {
    decompLoading.value = false;
  }
}

async function openRemind() {
  draftLoading.value = true;
  try {
    const draft = await aiMgmtApi.taskChaseDraft({
      scope: scope.value,
      ids: selectedIds.value,
      threshold: threshold.value,
      template: chase.template || undefined,
    });
    remindContent.value = draft.content || '';
    remindConvs.value = draft.conversationIds || [];
    remindVisible.value = true;
  } finally {
    draftLoading.value = false;
  }
}

async function sendRemind() {
  remindSending.value = true;
  try {
    const r = await aiMgmtApi.taskChaseRemind({
      content: remindContent.value,
      conversationIds: remindConvs.value,
    });
    ElMessage.success(`已发送 ${r.sent} 个群` + (r.failed ? `，失败 ${r.failed}` : ''));
    remindVisible.value = false;
  } finally {
    remindSending.value = false;
  }
}

async function runBrief() {
  briefLoading.value = true;
  try {
    const data = await aiMgmtApi.taskBriefPreview({
      brief: brief.value,
      assignMode: assignMode.value,
      assignToOwner: assignMode.value === 'owner',
    });
    briefTasks.value = (data.tasks || []).map((t: any) => {
      // 全员模式：若服务端未指定或只落了负责人，清空方便自己选（仍可改下拉）
      if (assignMode.value === 'members' && data.clearAssignee) {
        return { ...t, assigneeId: t.assigneeId || '', assigneeName: t.assigneeName || '' };
      }
      return t;
    });
    membersByProject.value = data.membersByProject || {};
    unmatched.value = data.unmatched || [];
    ElMessage.success(
      assignMode.value === 'members'
        ? `预览 ${briefTasks.value.length} 条，请在「指派给」中为每条选择成员`
        : `预览 ${briefTasks.value.length} 条`,
    );
  } finally {
    briefLoading.value = false;
  }
}

function syncName(row: any, id: string) {
  const m = (membersByProject.value[row.projectId] || []).find((x) => x.id === id);
  row.assigneeName = m?.name || '';
}

async function commitTasks() {
  if (!briefTasks.value.length) return;
  const missing = briefTasks.value.filter((t) => !String(t.assigneeId || '').trim());
  if (missing.length) {
    ElMessage.warning(`还有 ${missing.length} 条未选择指派成员`);
    return;
  }
  commitLoading.value = true;
  try {
    const r = await aiMgmtApi.taskDecomposeCommit({ tasks: briefTasks.value });
    ElMessage.success(`已创建 ${r.created || briefTasks.value.length} 条任务`);
    briefTasks.value = [];
  } finally {
    commitLoading.value = false;
  }
}

async function loadChase() {
  const s = await aiMgmtApi.taskChaseGet().catch(() => null);
  if (s) {
    chase.template = s.template || '';
    chase.threshold = s.threshold || 3;
    threshold.value = chase.threshold;
  }
}

async function saveChase() {
  chaseSaving.value = true;
  try {
    await aiMgmtApi.taskChaseSave({ template: chase.template, threshold: chase.threshold });
    ElMessage.success('已保存');
  } finally {
    chaseSaving.value = false;
  }
}

onMounted(() => {
  loadGaps();
  loadChase();
});
defineExpose({ reload: loadGaps });
</script>

<style scoped>
.tip { font-size: 12px; margin-bottom: 10px; line-height: 1.5; }
.bar { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 12px; align-items: center; }
.stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(100px, 1fr)); gap: 8px; margin-bottom: 10px; }
.stat { padding: 8px 10px; border-radius: 8px; background: #f5f7fa; display: flex; flex-direction: column; }
.stat b { font-size: 18px; }
.stat span { font-size: 12px; color: var(--el-text-color-secondary); }
.stat.warn { background: #fff7e6; }
.stat.danger { background: #fff1f0; }
.link { cursor: pointer; font-weight: 600; color: inherit; }
.link:hover { color: var(--el-color-primary); }
.tiny { font-size: 11px; }
.mt { margin-top: 12px; }
.muted { color: var(--el-text-color-secondary); }
</style>
