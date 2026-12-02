<template>
  <div>
    <div class="muted tip">
      筛选无排期 / 排期有问题的项目，勾选后可一键 AI 排期；可补充说明（如「两个月内上线」「先排一期 MVP」），AI 会结合项目情况生成阶段。
    </div>

    <div class="bar">
      <el-radio-group v-model="issue" size="small" @change="load">
        <el-radio-button value="NO_SCHEDULE">无排期</el-radio-button>
        <el-radio-button value="SCHEDULE_BAD">排期有问题</el-radio-button>
        <el-radio-button value="HAS_ISSUE">全部有问题</el-radio-button>
        <el-radio-button value="">全部</el-radio-button>
      </el-radio-group>
      <el-select v-model="issueMore" size="small" clearable placeholder="更多问题类型" style="width: 140px" @change="onMoreIssue">
        <el-option v-for="o in moreIssueOptions" :key="o.value" :label="o.label" :value="o.value" />
      </el-select>
      <el-input v-model="q" size="small" clearable placeholder="搜项目/负责人/部门" style="width: 200px" @keyup.enter="load" />
      <el-button size="small" type="primary" :loading="loading" @click="load">刷新</el-button>
    </div>

    <div v-if="summary" class="stats">
      <div class="stat"><b>{{ summary.total }}</b><span>扫描项目</span></div>
      <div class="stat danger"><b>{{ summary.noSchedule }}</b><span>无排期</span></div>
      <div class="stat warn"><b>{{ summary.scheduleBad }}</b><span>排期有问题</span></div>
      <div class="stat danger"><b>{{ summary.overdue }}</b><span>有逾期阶段</span></div>
      <div class="stat ok"><b>{{ summary.ok }}</b><span>正常</span></div>
    </div>

    <div class="auto-box">
      <div class="auto-hd">
        <b>一键 AI 排期</b>
        <span class="muted">已勾选 {{ selectedIds.length }} 个项目</span>
      </div>
      <el-input
        v-model="notes"
        type="textarea"
        :rows="3"
        maxlength="2000"
        show-word-limit
        placeholder="补充说明（可选）：例如「整体控制在 8 周内」「先做一期可演示版本，二期再完善」「本月内完成联调上线」"
      />
      <div class="bar" style="margin-top: 8px">
        <el-checkbox v-model="replace">覆盖已有排期（不勾选则跳过已有排期的项目）</el-checkbox>
        <el-button size="small" @click="selectAllVisible">全选当前列表</el-button>
        <el-button size="small" @click="clearSel">清空勾选</el-button>
        <el-button type="primary" size="small" :disabled="!selectedIds.length" :loading="previewLoading" @click="runPreview">
          AI 生成排期预览
        </el-button>
        <el-button type="success" size="small" :disabled="!committable.length" :loading="commitLoading" @click="runCommit">
          确认写入（{{ committable.length }}）
        </el-button>
      </div>
    </div>

    <el-table
      ref="tableRef"
      v-loading="loading"
      :data="rows"
      size="small"
      empty-text="暂无匹配项目"
      row-key="id"
      @selection-change="onSel"
    >
      <el-table-column type="selection" width="42" reserve-selection />
      <el-table-column label="项目" min-width="160">
        <template #default="{ row }">
          <a class="link" @click="$router.push('/projects/' + row.id)">{{ row.name }}</a>
          <div class="muted tiny">{{ row.departmentNames?.join('、') || '—' }}</div>
        </template>
      </el-table-column>
      <el-table-column label="负责人" prop="ownerName" width="90" />
      <el-table-column label="计划期" min-width="150">
        <template #default="{ row }">
          <span v-if="row.planStart">{{ row.planStart }} ~ {{ row.planEnd }}</span>
          <span v-else class="muted">未设</span>
        </template>
      </el-table-column>
      <el-table-column label="期数/阶段" width="100">
        <template #default="{ row }">{{ row.waveCount }} 期 · {{ row.scheduleCount }} 阶</template>
      </el-table-column>
      <el-table-column label="严重度" width="80">
        <template #default="{ row }">
          <el-tag v-if="row.severity === 'high'" size="small" type="danger">高</el-tag>
          <el-tag v-else-if="row.severity === 'medium'" size="small" type="warning">中</el-tag>
          <el-tag v-else size="small" type="success" effect="plain">正常</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="问题" min-width="220">
        <template #default="{ row }">
          <div v-if="!row.issues?.length" class="muted">—</div>
          <div v-for="(iss, i) in (row.issues || []).slice(0, 3)" :key="i" class="iss">{{ iss.message }}</div>
          <div v-if="(row.issues || []).length > 3" class="muted tiny">…共 {{ row.issues.length }} 条</div>
        </template>
      </el-table-column>
      <el-table-column label="" width="100" fixed="right">
        <template #default="{ row }">
          <el-button size="small" text type="primary" @click="$router.push('/projects/' + row.id + '?tab=schedule')">去排期</el-button>
        </template>
      </el-table-column>
    </el-table>

    <!-- 预览 -->
    <div v-if="proposals.length" class="preview">
      <div class="auto-hd">
        <b>排期预览</b>
        <span class="muted">可改阶段名/日期后再确认写入；灰色行为跳过</span>
      </div>
      <div v-for="p in proposals" :key="p.projectId" class="prop-card" :class="{ skip: !p.items?.length }">
        <div class="prop-hd">
          <b>{{ p.projectName }}</b>
          <span class="muted" v-if="p.planStart">计划 {{ p.planStart }} ~ {{ p.planEnd }}</span>
          <el-tag v-if="p.degraded" size="small" type="warning">规则兜底</el-tag>
          <span v-if="p.reason" class="muted">{{ p.reason }}</span>
        </div>
        <el-table v-if="p.items?.length" :data="p.items" size="small" max-height="240">
          <el-table-column label="期" width="90">
            <template #default="{ row }">
              <el-input v-model="row.waveName" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="阶段" min-width="120">
            <template #default="{ row }"><el-input v-model="row.name" size="small" /></template>
          </el-table-column>
          <el-table-column label="开始" width="140">
            <template #default="{ row }">
              <el-date-picker v-model="row.startDate" type="date" value-format="YYYY-MM-DD" size="small" style="width: 130px" />
            </template>
          </el-table-column>
          <el-table-column label="结束" width="140">
            <template #default="{ row }">
              <el-date-picker v-model="row.endDate" type="date" value-format="YYYY-MM-DD" size="small" style="width: 130px" />
            </template>
          </el-table-column>
          <el-table-column label="" width="56">
            <template #default="{ $index }">
              <el-button text type="danger" size="small" @click="p.items.splice($index, 1)">删</el-button>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiMgmtApi } from '../api';

const loading = ref(false);
const rows = ref<any[]>([]);
const summary = ref<any>(null);
const issueOptions = ref<any[]>([]);
const issue = ref('NO_SCHEDULE');
const issueMore = ref('');
const q = ref('');
const selectedIds = ref<string[]>([]);
const tableRef = ref<any>(null);

const notes = ref('');
const replace = ref(true);
const previewLoading = ref(false);
const commitLoading = ref(false);
const proposals = ref<any[]>([]);

const moreIssueOptions = computed(() =>
  (issueOptions.value || []).filter(
    (o: any) => !['NO_SCHEDULE', 'SCHEDULE_BAD', 'HAS_ISSUE', 'OK'].includes(o.value),
  ),
);

const committable = computed(() => proposals.value.filter((p) => (p.items || []).length > 0));

function onMoreIssue() {
  if (issueMore.value) {
    issue.value = issueMore.value;
    load();
  }
}

function onSel(list: any[]) {
  selectedIds.value = list.map((r) => r.id);
}

function selectAllVisible() {
  nextTick(() => {
    const tb = tableRef.value;
    if (!tb) return;
    rows.value.forEach((r) => tb.toggleRowSelection(r, true));
  });
}

function clearSel() {
  tableRef.value?.clearSelection?.();
  selectedIds.value = [];
}

async function load() {
  loading.value = true;
  try {
    const data = await aiMgmtApi.scheduleOverview({
      issue: issue.value || undefined,
      q: q.value || undefined,
    });
    rows.value = data.rows || [];
    summary.value = data.summary || null;
    issueOptions.value = data.issueOptions || [];
    // 切换筛选后清勾选，避免误操作旧选择
    clearSel();
  } catch {
    rows.value = [];
  } finally {
    loading.value = false;
  }
}

async function runPreview() {
  if (!selectedIds.value.length) return ElMessage.warning('请先勾选项目');
  previewLoading.value = true;
  try {
    const data = await aiMgmtApi.scheduleAutoPreview({
      projectIds: selectedIds.value,
      notes: notes.value || undefined,
      replace: replace.value,
    });
    proposals.value = data.proposals || [];
    const n = proposals.value.filter((p) => p.items?.length).length;
    if (!n) ElMessage.warning('没有生成可写入的排期（可能都已跳过）');
    else ElMessage.success(`已生成 ${n} 个项目的排期预览，共 ${data.stageCount || 0} 个阶段`);
  } finally {
    previewLoading.value = false;
  }
}

async function runCommit() {
  if (!committable.value.length) return;
  try {
    await ElMessageBox.confirm(
      `将为 ${committable.value.length} 个项目写入排期（覆盖其原有阶段），确定继续？`,
      '确认写入排期',
      { type: 'warning' },
    );
  } catch {
    return;
  }
  commitLoading.value = true;
  try {
    const r = await aiMgmtApi.scheduleAutoCommit({ proposals: proposals.value });
    ElMessage.success(`已写入 ${r.saved} 个项目` + (r.failed ? `，失败 ${r.failed}` : ''));
    proposals.value = [];
    await load();
  } finally {
    commitLoading.value = false;
  }
}

onMounted(load);
defineExpose({ reload: load });
</script>

<style scoped>
.tip { font-size: 12px; margin-bottom: 10px; line-height: 1.5; }
.bar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; align-items: center; }
.stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 8px; margin-bottom: 12px; }
.stat { padding: 10px 12px; border-radius: 8px; background: #f5f7fa; display: flex; flex-direction: column; gap: 2px; }
.stat b { font-size: 20px; }
.stat span { font-size: 12px; color: var(--el-text-color-secondary); }
.stat.warn { background: #fff7e6; }
.stat.danger { background: #fff1f0; }
.stat.ok { background: #f0f9eb; }
.auto-box {
  margin-bottom: 14px;
  padding: 12px 14px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  background: #fafbfc;
}
.auto-hd { display: flex; align-items: baseline; gap: 10px; margin-bottom: 8px; }
.link { cursor: pointer; color: inherit; font-weight: 600; }
.link:hover { color: var(--el-color-primary); }
.iss { font-size: 12px; line-height: 1.4; }
.tiny { font-size: 11px; }
.muted { color: var(--el-text-color-secondary); }
.preview { margin-top: 16px; display: flex; flex-direction: column; gap: 10px; }
.prop-card {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  padding: 10px 12px;
  background: #fff;
}
.prop-card.skip { opacity: 0.65; }
.prop-hd { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 8px; }
</style>
