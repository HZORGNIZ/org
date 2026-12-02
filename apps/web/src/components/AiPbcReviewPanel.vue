<template>
  <div class="apr" v-loading="loading">
    <div class="muted tip">
      这里处理<strong>计划审批</strong>（成员提交后的 SUBMITTED）。支持立刻一键「AI代审 + 拆解任务」，效果等同人工审批通过后再分解建任务；记录显示「（AI代审）」。
    </div>

    <div class="toolbar">
      <el-date-picker v-model="month" type="month" value-format="YYYY-MM" style="width: 140px" @change="reload" />
      <el-tag type="warning" effect="plain">待审核 {{ pendingCount }} 人</el-tag>
      <el-tag v-if="queuedCount" type="info" effect="plain">定时排队 {{ queuedCount }}</el-tag>
      <el-checkbox v-model="withDecompose">同时拆解任务</el-checkbox>
      <el-button
        type="primary"
        :disabled="!pendingCount"
        :loading="runningAll"
        @click="runAll"
      >一键评审全部（{{ pendingCount }}）</el-button>
      <el-button
        :disabled="!selectedIds.length"
        :loading="runningSel"
        @click="runSelected"
      >评审所选（{{ selectedIds.length }}）</el-button>
      <el-button text :loading="loading" @click="reload">刷新</el-button>
    </div>

    <el-table
      :data="rows"
      size="small"
      max-height="460"
      empty-text="本月没有待审核的 PBC"
      @selection-change="onSel"
    >
      <el-table-column type="selection" width="42" />
      <el-table-column label="成员" prop="name" width="100" />
      <el-table-column label="部门" prop="departmentName" min-width="120" show-overflow-tooltip />
      <el-table-column label="合计" width="70">
        <template #default="{ row }">{{ row.total }} 分</template>
      </el-table-column>
      <el-table-column label="事项" width="60" prop="itemCount" />
      <el-table-column label="摘要" min-width="220" show-overflow-tooltip>
        <template #default="{ row }">{{ row.itemsPreview || '—' }}</template>
      </el-table-column>
      <el-table-column label="提交/更新" width="150">
        <template #default="{ row }">{{ fmtTime(row.updatedAt) }}</template>
      </el-table-column>
      <el-table-column label="定时队列" width="150">
        <template #default="{ row }">
          <span v-if="row.queued" class="muted">将于 {{ fmtTime(row.queueRunAt) }}</span>
          <span v-else class="muted">—</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="150" fixed="right">
        <template #default="{ row }">
          <el-button
            text
            type="primary"
            size="small"
            :loading="runningOne === row.userId"
            @click="runOne(row)"
          >一键评审</el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-collapse class="schedule-collapse">
      <el-collapse-item name="schedule">
        <template #title>
          <span class="collapse-title">定时自动代审设置（可选）</span>
          <el-tag size="small" :type="auto.enabled ? 'success' : 'info'" effect="plain" class="collapse-tag">
            {{ auto.enabled ? `已开启 · 提交后 ${auto.delayMinutes} 分钟` : '未开启' }}
          </el-tag>
        </template>
        <div class="auto-card">
          <div class="auto-row">
            <span>开启定时代审</span>
            <el-switch v-model="auto.enabled" @change="saveAuto" />
          </div>
          <div class="auto-row">
            <span>成员提交后延迟</span>
            <el-radio-group v-model="auto.delayMinutes" size="small" :disabled="!auto.enabled" @change="saveAuto">
              <el-radio-button :value="30">30 分钟</el-radio-button>
              <el-radio-button :value="60">60 分钟</el-radio-button>
            </el-radio-group>
          </div>
          <div class="auto-row">
            <el-checkbox v-model="auto.autoDecompose" :disabled="!auto.enabled" @change="saveAuto">
              到期自动拆解任务
            </el-checkbox>
          </div>
          <div class="muted auto-hint">
            开启后：成员提交计划会进入 Redis 延时队列，到期由 Worker 真实执行「AI代审」（可拆任务）；人工先审/退回会自动取消排队。
            下方「定时排队」列表即当前未执行的真实任务。
          </div>

          <div v-if="queue.length" class="queue-box">
            <div class="auto-title">当前定时排队（{{ queue.length }}）</div>
            <el-table :data="queue" size="small" max-height="220">
              <el-table-column label="成员" width="120">
                <template #default="{ row }">{{ nameOf(row.ownerId) }}</template>
              </el-table-column>
              <el-table-column label="月份" prop="month" width="90" />
              <el-table-column label="预计执行" min-width="160">
                <template #default="{ row }">{{ fmtTime(row.runAt) }}</template>
              </el-table-column>
              <el-table-column label="状态" prop="state" width="90" />
              <el-table-column label="拆解" width="70">
                <template #default="{ row }">{{ row.decompose ? '是' : '否' }}</template>
              </el-table-column>
            </el-table>
          </div>
          <div v-else class="muted empty-q">当前没有排队中的定时代审任务。</div>
        </div>
      </el-collapse-item>
    </el-collapse>

    <div class="logs">
      <div class="sum-head">
        <div class="auto-title">AI 代审记录</div>
        <el-button size="small" :loading="logsLoading" @click="loadLogs">刷新记录</el-button>
      </div>
      <el-table :data="logs" size="small" max-height="320" empty-text="暂无 AI 代审记录">
        <el-table-column label="时间" width="160">
          <template #default="{ row }">{{ fmtTime(row.createdAt) }}</template>
        </el-table-column>
        <el-table-column label="月份" prop="month" width="90" />
        <el-table-column label="成员" prop="ownerName" width="100" />
        <el-table-column label="动作" width="140">
          <template #default="{ row }">
            <el-tag size="small" type="success">{{ row.label || 'AI代审' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="审批人" width="100">
          <template #default>（AI代审）</template>
        </el-table-column>
        <el-table-column label="说明" prop="note" min-width="200" show-overflow-tooltip />
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiMgmtApi } from '../api';

function thisMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, '0')}`;
}

const month = ref(thisMonth());
const loading = ref(false);
const rows = ref<any[]>([]);
const queue = ref<any[]>([]);
const logs = ref<any[]>([]);
const logsLoading = ref(false);
const selectedIds = ref<string[]>([]);
const withDecompose = ref(true);
const runningAll = ref(false);
const runningSel = ref(false);
const runningOne = ref('');
const auto = reactive({ enabled: false, delayMinutes: 30 as 30 | 60, autoDecompose: true });
let autoTimer: any = null;

const pendingCount = computed(() => rows.value.length);
const queuedCount = computed(() => queue.value.length);

const nameMap = computed(() => {
  const m = new Map<string, string>();
  for (const r of rows.value) m.set(r.userId, r.name);
  return m;
});

function nameOf(id: string) {
  return nameMap.value.get(id) || id.slice(0, 8);
}

function fmtTime(v: string) {
  return v ? String(v).slice(0, 19).replace('T', ' ') : '—';
}

function onSel(list: any[]) {
  selectedIds.value = list.map((x) => x.userId);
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
      ElMessage.success('定时代审设置已保存');
    } catch (e: any) {
      ElMessage.error(e?.response?.data?.message || '保存失败');
    }
  }, 280);
}

async function loadPending() {
  loading.value = true;
  try {
    const r = await aiMgmtApi.pbcAutoReviewPending(month.value);
    rows.value = r?.rows || [];
    queue.value = r?.queue || [];
    selectedIds.value = [];
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '加载待审核失败');
  } finally {
    loading.value = false;
  }
}

async function loadLogs() {
  logsLoading.value = true;
  try {
    const r = await aiMgmtApi.pbcAutoReviewLogs(month.value);
    logs.value = r?.logs || [];
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '记录加载失败');
  } finally {
    logsLoading.value = false;
  }
}

async function reload() {
  await Promise.all([loadPending(), loadLogs(), loadAuto()]);
}

async function doRun(userIds?: string[], allPending = false) {
  const r = await aiMgmtApi.pbcAutoReviewRunNow({
    month: month.value,
    userIds,
    allPending,
    decompose: withDecompose.value,
  });
  const msg = `完成：通过 ${r?.approved ?? 0} · 跳过 ${r?.skipped ?? 0} · 失败 ${r?.failed ?? 0}`;
  if (r?.failed) ElMessage.warning(msg);
  else ElMessage.success(msg);
  await reload();
}

async function runAll() {
  try {
    await ElMessageBox.confirm(
      `将对 ${pendingCount.value} 人执行 AI代审${withDecompose.value ? '并拆解任务' : ''}，确定？`,
      '一键评审全部',
      { type: 'warning' },
    );
  } catch {
    return;
  }
  runningAll.value = true;
  try {
    await doRun(undefined, true);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '评审失败');
  } finally {
    runningAll.value = false;
  }
}

async function runSelected() {
  if (!selectedIds.value.length) return;
  try {
    await ElMessageBox.confirm(
      `将对所选 ${selectedIds.value.length} 人执行 AI代审${withDecompose.value ? '并拆解任务' : ''}，确定？`,
      '评审所选',
      { type: 'warning' },
    );
  } catch {
    return;
  }
  runningSel.value = true;
  try {
    await doRun(selectedIds.value, false);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '评审失败');
  } finally {
    runningSel.value = false;
  }
}

async function runOne(row: any) {
  runningOne.value = row.userId;
  try {
    await doRun([row.userId], false);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '评审失败');
  } finally {
    runningOne.value = '';
  }
}

onMounted(reload);

defineExpose({ reload });
</script>

<style scoped>
.tip {
  margin-bottom: 12px;
  line-height: 1.5;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}
.schedule-collapse {
  margin-top: 18px;
  border: none;
}
.collapse-title {
  font-weight: 600;
  margin-right: 8px;
}
.collapse-tag {
  margin-left: 4px;
}
.auto-card {
  padding: 4px 2px 8px;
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
  line-height: 1.55;
  margin-bottom: 10px;
}
.auto-title {
  font-weight: 700;
  margin-bottom: 8px;
}
.queue-box {
  margin-top: 8px;
}
.empty-q {
  margin-top: 6px;
}
.logs {
  margin-top: 18px;
}
.sum-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.muted {
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
</style>
