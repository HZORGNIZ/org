<template>
  <div>
    <div class="muted tip">
      扫描进行中项目的排期健康度：无排期、计划期缺失、阶段逾期/重叠/超出计划期、长周期仅一期等。可点进项目「排期计划」补全多期排期。
    </div>
    <div class="bar">
      <el-select v-model="issue" size="small" clearable placeholder="问题类型" style="width: 160px" @change="load">
        <el-option v-for="o in issueOptions" :key="o.value" :label="o.label" :value="o.value" />
      </el-select>
      <el-input v-model="q" size="small" clearable placeholder="搜项目/负责人/部门" style="width: 200px" @keyup.enter="load" />
      <el-button size="small" type="primary" :loading="loading" @click="load">刷新</el-button>
    </div>
    <div v-if="summary" class="stats">
      <div class="stat"><b>{{ summary.total }}</b><span>扫描项目</span></div>
      <div class="stat warn"><b>{{ summary.withIssues }}</b><span>有问题</span></div>
      <div class="stat danger"><b>{{ summary.noSchedule }}</b><span>无排期</span></div>
      <div class="stat danger"><b>{{ summary.overdue }}</b><span>有逾期阶段</span></div>
      <div class="stat ok"><b>{{ summary.ok }}</b><span>正常</span></div>
    </div>
    <el-table v-loading="loading" :data="rows" size="small" empty-text="暂无匹配项目">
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
      <el-table-column label="问题" min-width="240">
        <template #default="{ row }">
          <div v-if="!row.issues?.length" class="muted">—</div>
          <div v-for="(iss, i) in (row.issues || []).slice(0, 4)" :key="i" class="iss">{{ iss.message }}</div>
          <div v-if="(row.issues || []).length > 4" class="muted tiny">…共 {{ row.issues.length }} 条</div>
        </template>
      </el-table-column>
      <el-table-column label="" width="100" fixed="right">
        <template #default="{ row }">
          <el-button size="small" text type="primary" @click="$router.push('/projects/' + row.id + '?tab=schedule')">去排期</el-button>
        </template>
      </el-table-column>
    </el-table>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { aiMgmtApi } from '../api';

const loading = ref(false);
const rows = ref<any[]>([]);
const summary = ref<any>(null);
const issueOptions = ref<any[]>([]);
const issue = ref('HAS_ISSUE');
const q = ref('');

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
  } catch {
    rows.value = [];
  } finally {
    loading.value = false;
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
.link { cursor: pointer; color: inherit; font-weight: 600; }
.link:hover { color: var(--el-color-primary); }
.iss { font-size: 12px; line-height: 1.4; }
.tiny { font-size: 11px; }
.muted { color: var(--el-text-color-secondary); }
</style>
