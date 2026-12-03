<template>
  <div class="page-card psc-card" v-loading="loading">
    <div class="block-title-row">
      <span class="block-title">项目排期计划</span>
      <div class="psc-actions">
        <template v-if="!editing">
          <el-button v-if="editable" size="small" @click="addWave">＋ 添加一期</el-button>
          <el-button v-if="editable && !waveItems.length" size="small" type="primary" @click="fillTemplate">一键生成本期标准阶段</el-button>
          <el-button v-if="editable" size="small" :type="waveItems.length ? 'primary' : 'default'" plain @click="startEdit">
            {{ waveItems.length ? '编辑本期排期' : '手动添加阶段' }}
          </el-button>
        </template>
        <template v-else>
          <el-button size="small" @click="addRow">＋ 添加阶段</el-button>
          <el-button size="small" @click="cancelEdit">取消</el-button>
          <el-button size="small" type="primary" :loading="saving" @click="save">保存本期</el-button>
        </template>
      </div>
    </div>

    <div class="psc-meta">
      <span v-if="data.startDate" class="psc-period">
        项目计划期 <b>{{ data.startDate }} ~ {{ data.endDate }}</b>
        <span class="muted">（共 {{ projectDays }} 天）</span>
      </span>
      <span v-else class="muted">项目还没设定计划起止日期，排期可先按阶段填写</span>
      <span v-if="allItems.length" class="psc-stat">
        <i class="psc-dot is-done"></i>已完成 {{ summary.done }}
        <i class="psc-dot is-doing"></i>进行中 {{ summary.doing }}
        <i class="psc-dot is-planned"></i>未开始 {{ summary.planned }}
        <em v-if="summary.overdue" class="psc-overdue">逾期 {{ summary.overdue }}</em>
      </span>
    </div>

    <!-- 期数切换 -->
    <div class="wave-bar">
      <el-radio-group v-model="activeWave" size="small" @change="onWaveChange">
        <el-radio-button v-for="w in waves" :key="w.wave" :value="w.wave">
          {{ w.waveName }}（{{ w.items?.length || countWave(w.wave) }}）
        </el-radio-button>
      </el-radio-group>
      <el-input
        v-if="editable && !editing && waveItems.length"
        v-model="waveNameDraft"
        size="small"
        class="wave-name-input"
        maxlength="20"
        placeholder="期名"
        @change="renameWave"
      />
    </div>

    <div v-if="!editing && !waveItems.length" class="muted empty">
      <template v-if="editable">
        {{ activeWaveName }}还没有排期阶段。可「一键生成本期标准阶段」，或点「手动添加阶段」填写。
      </template>
      <template v-else>
        {{ activeWaveName }}还没有排期阶段。仅项目负责人或管理员可编辑排期。
      </template>
    </div>

    <div v-else-if="!editing" class="psc-list">
      <div
        v-for="(it, i) in waveItems"
        :key="it.id || i"
        class="psc-row"
        :class="[`is-${(it.status || 'PLANNED').toLowerCase()}`, { 'is-dragging': dragFrom === i }]"
        @dragover.prevent
        @drop.prevent="onRowDrop(i)"
        @dragend="dragFrom = -1"
      >
        <div class="psc-line">
          <span
            v-if="editable"
            class="psc-drag"
            draggable="true"
            title="拖动调整顺序"
            @dragstart.stop="onRowDragStart(i)"
          >
            <el-icon><Rank /></el-icon>
          </span>
          <span class="psc-no">{{ i + 1 }}</span>
          <span class="psc-name" :title="it.name">{{ it.name }}</span>
          <el-tag size="small" :type="tagType(it)" effect="plain" class="psc-tag">{{ statusText(it) }}</el-tag>
          <span class="psc-range">{{ it.startDate }} ~ {{ it.endDate }}</span>
          <span class="psc-days">{{ it.days }} 天</span>
          <el-button v-if="editable" text type="primary" size="small" @click="startEdit">编辑</el-button>
        </div>
        <div class="psc-track">
          <div class="psc-bar" :style="barStyle(it)"></div>
          <span v-if="todayPercent !== null" class="psc-today" :style="{ left: todayPercent + '%' }" title="今天"></span>
        </div>
        <div v-if="it.note" class="psc-note">{{ it.note }}</div>
      </div>
      <div class="psc-legend muted">
        进度条按项目计划期铺开；可添加多期（一期/二期…）分别排阶段。{{ editable ? '按住行首图标拖动可调整本期顺序。' : '' }}
      </div>
    </div>

    <div v-else class="psc-edit">
      <div
        v-for="(row, i) in draft"
        :key="row._key"
        class="psc-edit-row"
        :class="{ 'is-dragging': dragFrom === i }"
        @dragover.prevent
        @drop.prevent="onDraftDrop(i)"
        @dragend="dragFrom = -1"
      >
        <span
          class="psc-drag"
          draggable="true"
          title="拖动调整顺序"
          @dragstart.stop="onDraftDragStart(i)"
        >
          <el-icon><Rank /></el-icon>
        </span>
        <span class="psc-no">{{ i + 1 }}</span>
        <el-input
          v-model="row.name"
          size="small"
          placeholder="阶段名（如 需求评审）"
          class="pe-name"
          maxlength="40"
          @mousedown.stop
        />
        <el-date-picker
          v-model="row.startDate"
          type="date"
          size="small"
          value-format="YYYY-MM-DD"
          placeholder="开始"
          class="pe-date"
          :teleported="true"
          @mousedown.stop
        />
        <span class="pe-sep">~</span>
        <el-date-picker
          v-model="row.endDate"
          type="date"
          size="small"
          value-format="YYYY-MM-DD"
          placeholder="结束"
          class="pe-date"
          :teleported="true"
          @mousedown.stop
        />
        <el-select v-model="row.status" size="small" class="pe-status" @mousedown.stop>
          <el-option label="未开始" value="PLANNED" />
          <el-option label="进行中" value="DOING" />
          <el-option label="已完成" value="DONE" />
        </el-select>
        <el-input
          v-model="row.note"
          size="small"
          placeholder="交付物/备注（可选）"
          class="pe-note"
          maxlength="200"
          @mousedown.stop
        />
        <el-button text type="danger" size="small" @click="removeDraft(i)">删除</el-button>
      </div>
      <div v-if="!draft.length" class="muted empty">还没有阶段，点上方「＋ 添加阶段」或先取消再「一键生成本期标准阶段」</div>
      <div class="muted psc-tip">保存会更新本期阶段，并保留其它期的排期。</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { Rank } from '@element-plus/icons-vue';
import { projectsApi } from '../api';

type DraftRow = {
  _key: string;
  name: string;
  startDate: string;
  endDate: string;
  status: string;
  note: string;
};

const props = withDefaults(defineProps<{ projectId: string; canEdit?: boolean }>(), { canEdit: false });

const STD_STAGES = ['需求评审', '开发', '测试', '联调', '上线', '验收'];

const loading = ref(false);
const saving = ref(false);
const editing = ref(false);
const data = ref<any>({ items: [], waves: [], summary: {} });
const draft = ref<DraftRow[]>([]);
const activeWave = ref(1);
const waveNameDraft = ref('第一期');
let draftKeySeq = 0;
function nextDraftKey() {
  draftKeySeq += 1;
  return `d-${Date.now()}-${draftKeySeq}`;
}

const allItems = computed<any[]>(() => data.value.items || []);
const waves = computed(() => {
  const list = data.value.waves?.length
    ? data.value.waves
    : [{ wave: 1, waveName: '第一期', items: [] }];
  return list;
});
const waveItems = computed(() => allItems.value.filter((x) => (x.wave || 1) === activeWave.value));
const activeWaveName = computed(() => waves.value.find((w: any) => w.wave === activeWave.value)?.waveName || `第${activeWave.value}期`);
const summary = computed(() => data.value.summary || { total: 0, done: 0, doing: 0, planned: 0, overdue: 0 });
const editable = computed(() => !!props.canEdit || data.value.canEdit === true);

const projectDays = computed(() => {
  const s = data.value.startDate;
  const e = data.value.endDate;
  if (!s || !e) return 0;
  return Math.max(1, diffDays(s, e) + 1);
});

const domain = computed<[string, string] | null>(() => {
  if (data.value.startDate && data.value.endDate) return [data.value.startDate, data.value.endDate];
  const list = waveItems.value.length ? waveItems.value : allItems.value;
  if (!list.length) return null;
  const starts = list.map((x: any) => x.startDate).sort();
  const ends = list.map((x: any) => x.endDate).sort();
  return [starts[0], ends[ends.length - 1]];
});

const todayPercent = computed<number | null>(() => {
  const d = domain.value;
  const today = data.value.today;
  if (!d || !today) return null;
  const span = diffDays(d[0], d[1]) + 1;
  const off = diffDays(d[0], today);
  if (off < 0 || off > span) return null;
  return Math.min(100, Math.max(0, Number(((off / span) * 100).toFixed(2))));
});

function countWave(w: number) {
  return allItems.value.filter((x) => (x.wave || 1) === w).length;
}
function barStyle(it: any) {
  const d = domain.value;
  if (!d) return { left: '0%', width: '100%' };
  const span = diffDays(d[0], d[1]) + 1;
  const off = Math.min(Math.max(diffDays(d[0], it.startDate), 0), span - 1);
  const len = Math.min(Math.max(diffDays(it.startDate, it.endDate) + 1, 1), span - off);
  return { left: pct(off / span), width: pct(Math.max(len / span, 0.02)) };
}
function pct(v: number) {
  return `${Math.max(0, Math.min(100, v * 100)).toFixed(2)}%`;
}
function diffDays(a: string, b: string) {
  const t1 = Date.parse(a + 'T00:00:00Z');
  const t2 = Date.parse(b + 'T00:00:00Z');
  if (Number.isNaN(t1) || Number.isNaN(t2)) return 0;
  return Math.round((t2 - t1) / 86400000);
}
function addDays(a: string, n: number) {
  const t = Date.parse(a + 'T00:00:00Z');
  return new Date(t + n * 86400000).toISOString().slice(0, 10);
}
function statusText(it: any) {
  if (it.overdue) return '已逾期';
  return it.status === 'DONE' ? '已完成' : it.status === 'DOING' ? '进行中' : '未开始';
}
function tagType(it: any) {
  if (it.overdue) return 'danger';
  return it.status === 'DONE' ? 'success' : it.status === 'DOING' ? 'primary' : 'info';
}

function toPayloadItem(r: any, wave: number, waveName: string) {
  return {
    name: r.name,
    startDate: r.startDate,
    endDate: r.endDate,
    status: r.status,
    note: r.note || null,
    wave,
    waveName,
  };
}

async function load() {
  if (!props.projectId) return;
  loading.value = true;
  try {
    data.value = await projectsApi.schedule(props.projectId);
    if (!waves.value.some((w: any) => w.wave === activeWave.value)) activeWave.value = waves.value[0]?.wave || 1;
    waveNameDraft.value = activeWaveName.value;
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '排期加载失败');
  } finally {
    loading.value = false;
  }
}

function onWaveChange() {
  editing.value = false;
  draft.value = [];
  waveNameDraft.value = activeWaveName.value;
}

function startEdit() {
  draft.value = waveItems.value.map((it: any) => ({
    _key: nextDraftKey(),
    name: it.name || '',
    startDate: it.startDate || '',
    endDate: it.endDate || '',
    status: it.status || 'PLANNED',
    note: it.note || '',
  }));
  if (!draft.value.length) {
    addRow();
  }
  editing.value = true;
}

function fillTemplate() {
  const start = data.value.startDate || data.value.today || new Date().toISOString().slice(0, 10);
  const end = data.value.endDate || addDays(start, 41);
  const total = Math.max(diffDays(start, end) + 1, STD_STAGES.length);
  const n = STD_STAGES.length;
  draft.value = STD_STAGES.map((name, i) => {
    const s = addDays(start, Math.floor((i * total) / n));
    const e = i === n - 1 ? addDays(start, total - 1) : addDays(start, Math.floor(((i + 1) * total) / n) - 1);
    return {
      _key: nextDraftKey(),
      name,
      startDate: s,
      endDate: e < s ? s : e,
      status: 'PLANNED',
      note: '',
    };
  });
  editing.value = true;
}

function addRow() {
  const last = draft.value[draft.value.length - 1];
  const s = last?.endDate || data.value.startDate || data.value.today || new Date().toISOString().slice(0, 10);
  draft.value.push({
    _key: nextDraftKey(),
    name: '',
    startDate: s,
    endDate: last?.endDate || s,
    status: 'PLANNED',
    note: '',
  });
}

function removeDraft(i: number) {
  draft.value.splice(i, 1);
}

function cancelEdit() {
  editing.value = false;
  draft.value = [];
}

async function addWave() {
  if (!editable.value) return;
  const max = Math.max(0, ...waves.value.map((w: any) => w.wave));
  if (max >= 8) return ElMessage.warning('最多 8 期');
  const next = max + 1;
  const start = data.value.startDate || data.value.today || new Date().toISOString().slice(0, 10);
  const payload = [
    ...allItems.value.map((r: any) =>
      toPayloadItem(r, r.wave || 1, r.waveName || `第${r.wave || 1}期`),
    ),
    {
      name: '阶段规划',
      startDate: start,
      endDate: start,
      status: 'PLANNED',
      note: null,
      wave: next,
      waveName: `第${next}期`,
    },
  ];
  saving.value = true;
  try {
    data.value = await projectsApi.saveSchedule(props.projectId, payload);
    activeWave.value = next;
    waveNameDraft.value = `第${next}期`;
    ElMessage.success(`已添加第${next}期`);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '添加期数失败');
  } finally {
    saving.value = false;
  }
}

async function renameWave() {
  const name = waveNameDraft.value.trim();
  if (!name) return;
  const payload = allItems.value.map((r: any) =>
    toPayloadItem(
      r,
      r.wave || 1,
      (r.wave || 1) === activeWave.value ? name : r.waveName || `第${r.wave || 1}期`,
    ),
  );
  if (!payload.length) {
    ElMessage.info('请先添加阶段后再改期名');
    return;
  }
  try {
    data.value = await projectsApi.saveSchedule(props.projectId, payload);
    ElMessage.success('期名已更新');
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '期名保存失败');
  }
}

const dragFrom = ref(-1);
const reorderSaving = ref(false);

function onRowDragStart(i: number) {
  if (reorderSaving.value) return;
  dragFrom.value = i;
}

async function onRowDrop(target: number) {
  const from = dragFrom.value;
  dragFrom.value = -1;
  if (from < 0 || from === target || reorderSaving.value) return;
  const cur = [...waveItems.value];
  const [moved] = cur.splice(from, 1);
  cur.splice(target, 0, moved);
  const others = allItems.value.filter((x) => (x.wave || 1) !== activeWave.value);
  const payload = [
    ...others.map((r: any) => toPayloadItem(r, r.wave || 1, r.waveName || `第${r.wave || 1}期`)),
    ...cur.map((r: any) => toPayloadItem(r, activeWave.value, activeWaveName.value)),
  ];
  reorderSaving.value = true;
  try {
    data.value = await projectsApi.saveSchedule(props.projectId, payload);
    ElMessage.success('阶段顺序已保存');
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '顺序保存失败');
  } finally {
    reorderSaving.value = false;
  }
}

function onDraftDragStart(i: number) {
  dragFrom.value = i;
}
function onDraftDrop(target: number) {
  const from = dragFrom.value;
  dragFrom.value = -1;
  if (from < 0 || from === target) return;
  const list = [...draft.value];
  const [moved] = list.splice(from, 1);
  list.splice(target, 0, moved);
  draft.value = list;
}

async function save() {
  for (let i = 0; i < draft.value.length; i += 1) {
    const r = draft.value[i];
    if (!String(r.name || '').trim()) return ElMessage.warning(`第 ${i + 1} 个阶段缺名称`);
    if (!r.startDate || !r.endDate) return ElMessage.warning(`阶段「${r.name.trim()}」缺开始/结束日期`);
    if (diffDays(r.startDate, r.endDate) < 0) return ElMessage.warning(`阶段「${r.name.trim()}」的结束日不能早于开始日`);
  }
  const others = allItems.value.filter((x) => (x.wave || 1) !== activeWave.value);
  const waveName = waveNameDraft.value.trim() || activeWaveName.value;
  const payload = [
    ...others.map((r: any) => toPayloadItem(r, r.wave || 1, r.waveName || `第${r.wave || 1}期`)),
    ...draft.value.map((r) => ({
      name: r.name.trim(),
      startDate: r.startDate,
      endDate: r.endDate,
      status: r.status,
      note: (r.note || '').trim() || null,
      wave: activeWave.value,
      waveName,
    })),
  ];
  saving.value = true;
  try {
    data.value = await projectsApi.saveSchedule(props.projectId, payload);
    editing.value = false;
    draft.value = [];
    ElMessage.success('排期已保存');
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '保存失败');
  } finally {
    saving.value = false;
  }
}

onMounted(load);
watch(
  () => props.projectId,
  () => {
    editing.value = false;
    draft.value = [];
    activeWave.value = 1;
    load();
  },
);
</script>

<style scoped>
.psc-card { display: flex; flex-direction: column; gap: 10px; }
.block-title-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.block-title { font-weight: 600; font-size: 15px; }
.psc-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.psc-meta { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 13px; color: #606266; }
.psc-period b { color: #1f2d3d; }
.psc-stat { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }
.psc-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.psc-dot.is-done { background: #67c23a; }
.psc-dot.is-doing { background: #2f6fed; }
.psc-dot.is-planned { background: #c0c4cc; }
.psc-overdue { margin-left: 4px; padding: 0 6px; border-radius: 999px; background: #fef0f0; color: #f56c6c; font-style: normal; }
.wave-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.wave-name-input { width: 120px; }
.psc-list { display: flex; flex-direction: column; gap: 8px; }
.psc-row { padding: 10px 12px; border: 1px solid var(--el-border-color-lighter); border-radius: 10px; background: #fff; }
.psc-row.is-dragging { opacity: 0.6; }
.psc-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.psc-drag { cursor: grab; color: #909399; display: inline-flex; align-items: center; padding: 2px; flex-shrink: 0; }
.psc-drag:active { cursor: grabbing; }
.psc-no { width: 22px; text-align: center; color: #909399; font-size: 12px; }
.psc-name { font-weight: 600; min-width: 80px; }
.psc-range { font-size: 12px; color: #606266; }
.psc-days { font-size: 12px; color: #909399; }
.psc-track { position: relative; height: 8px; margin-top: 8px; background: #f0f2f5; border-radius: 4px; overflow: hidden; }
.psc-bar { position: absolute; top: 0; bottom: 0; background: linear-gradient(90deg, #8eb8ff, #2f6fed); border-radius: 4px; }
.psc-row.is-done .psc-bar { background: linear-gradient(90deg, #95d475, #67c23a); }
.psc-row.is-doing .psc-bar { background: linear-gradient(90deg, #79bbff, #409eff); }
.psc-today { position: absolute; top: -2px; bottom: -2px; width: 2px; background: #e6a23c; }
.psc-note { margin-top: 6px; font-size: 12px; color: #909399; }
.psc-legend { font-size: 12px; margin-top: 4px; }
.psc-edit { display: flex; flex-direction: column; gap: 8px; }
.psc-edit-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.psc-edit-row.is-dragging { opacity: 0.6; }
.pe-name { width: 140px; }
.pe-date { width: 140px; }
.pe-status { width: 100px; }
.pe-note { flex: 1; min-width: 120px; }
.pe-sep { color: #909399; }
.psc-tip { font-size: 12px; }
.empty { padding: 12px 0; }
.muted { color: var(--el-text-color-secondary); }
</style>
