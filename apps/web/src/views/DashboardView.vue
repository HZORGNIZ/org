<template>
  <div class="page dash-page">
    <!-- 顶栏：周/月 + 周期选择 -->
    <div class="page-head">
      <div>
        <div class="page-title">数据看板</div>
        <div class="muted head-desc">管理者总览 · 投入 / 产出 / 风险 / 趋势</div>
      </div>
      <div class="head-right">
        <el-radio-group v-model="mode" size="small" @change="onModeChange">
          <el-radio-button value="week">按周</el-radio-button>
          <el-radio-button value="month">按月</el-radio-button>
        </el-radio-group>
        <el-select
          v-if="mode === 'week'"
          v-model="weekKey"
          size="small"
          style="width: 220px"
          filterable
          @change="loadHub"
        >
          <el-option
            v-for="w in weekOptions"
            :key="w.value"
            :label="(w.tag ? `[${w.tag}] ` : '') + w.label"
            :value="w.value"
          />
        </el-select>
        <el-select
          v-else
          v-model="monthKey"
          size="small"
          style="width: 160px"
          @change="loadHub"
        >
          <el-option
            v-for="m in monthOptions"
            :key="m.value"
            :label="(m.tag ? `[${m.tag}] ` : '') + m.label"
            :value="m.value"
          />
        </el-select>
        <el-button text type="primary" size="small" :loading="hubLoading" @click="loadHub">刷新</el-button>
      </div>
    </div>

    <el-tabs v-model="tab" class="dash-tabs" @tab-change="onTabChange">
      <!-- ========== 管理者概览 ========== -->
      <el-tab-pane label="概览" name="overview">
        <div v-loading="hubLoading" class="overview">
          <!-- Hero -->
          <section class="hero">
            <div class="hero-bg" />
            <div class="hero-inner">
              <div class="hero-top">
                <div>
                  <div class="hero-eyebrow">HZ · Management Pulse</div>
                  <h1 class="hero-title">{{ hub?.label || '经营脉冲' }}</h1>
                  <p class="hero-sub">
                    {{ hub?.from }} → {{ hub?.to }}
                    <span v-if="hub?.isClosed" class="pill">完整周期</span>
                    <span v-else class="pill live">进行中</span>
                  </p>
                </div>
                <div class="hero-live">
                  <div class="live-label">实时风险</div>
                  <div class="live-row">
                    <div class="live-num">{{ kpi.taskOverdue ?? 0 }}</div>
                    <div class="live-cap">逾期末完成</div>
                  </div>
                  <div class="live-meta">任务完成率 {{ kpi.taskRate ?? 0 }}%（{{ kpi.taskDone }}/{{ kpi.taskTotal }}）</div>
                </div>
              </div>

              <div class="kpi-grid">
                <div v-for="c in kpiCards" :key="c.key" class="kpi" :data-tone="c.tone">
                  <div class="kpi-val">{{ c.value }}</div>
                  <div class="kpi-label">{{ c.label }}</div>
                  <div v-if="c.hint" class="kpi-hint">{{ c.hint }}</div>
                </div>
              </div>
              <p class="hero-note">{{ hub?.liveNote }}</p>
            </div>
          </section>

          <!-- 公司趋势 -->
          <section class="panel trend-panel">
            <TrendChart
              :title="mode === 'week' ? '公司趋势 · 近 12 周' : '公司趋势 · 近 12 月'"
              :subtitle="'投入（工时/日报）与产出（完成任务/进展）对照 · 可点图例显隐'"
              :labels="hub?.trends?.labels || []"
              :series="hub?.trends?.series || []"
            />
          </section>

          <!-- 投入 / 产出 双栏 -->
          <div class="split">
            <section class="panel">
              <div class="sec-hd">
                <h2>投入度</h2>
                <span class="muted">谁在投入 · 覆盖是否足够</span>
              </div>
              <div class="mini-grid">
                <DashboardRankCard title="人员工时" :subtitle="hub?.boards?.hoursLabel" :rows="asRows(hub?.boards?.hours)" />
                <DashboardRankCard title="人员日报" :subtitle="hub?.boards?.reportsLabel" :rows="asRows(hub?.boards?.reports)" />
                <DashboardRankCard title="部门工时" :subtitle="hub?.label" :rows="asRows(hub?.boards?.deptHours)" />
                <DashboardRankCard title="部门日报" :subtitle="hub?.label" :rows="asRows(hub?.boards?.deptReports)" />
              </div>
            </section>
            <section class="panel">
              <div class="sec-hd">
                <h2>产出与风险</h2>
                <span class="muted">完成率 · 逾期 · 进展（任务为实时）</span>
              </div>
              <div class="mini-grid">
                <DashboardRankCard title="部门完成率" subtitle="实时" :rows="asRows(hub?.boards?.deptTaskRate)" />
                <DashboardRankCard title="部门逾期" subtitle="实时" :rows="asRows(hub?.boards?.deptOverdue)" empty-text="暂无逾期" />
                <DashboardRankCard title="项目完成率" subtitle="实时" :rows="asRows(hub?.boards?.projectTaskRate)" />
                <DashboardRankCard
                  :title="mode === 'week' ? 'AI 个人评估（周）' : 'AI 个人评估（月）'"
                  :subtitle="hub?.aiRanks?.periodKey || '暂未发布'"
                  :rows="asRows(hub?.aiRanks?.users)"
                  empty-text="本期尚未发布 AI 评估"
                />
              </div>
            </section>
          </div>

          <!-- AI 工作 -->
          <section class="panel ai-panel">
            <div class="sec-hd">
              <h2>AI 助理本期工作</h2>
              <span class="muted">{{ hub?.aiWork?.periodLabel }}</span>
            </div>
            <div class="ai-stats">
              <div class="stat"><b>{{ hub?.aiWork?.summary?.aiCalls ?? 0 }}</b><span>调用次数</span></div>
              <div class="stat"><b>{{ hub?.aiWork?.summary?.groupishCalls ?? 0 }}</b><span>群侧/汇总</span></div>
              <div class="stat"><b>{{ hub?.aiWork?.summary?.progressUpdates ?? 0 }}</b><span>进展产出</span></div>
              <div class="stat"><b>{{ hub?.aiWork?.summary?.projectsTouched ?? 0 }}</b><span>覆盖项目</span></div>
            </div>
            <div class="caps">
              <div v-for="c in hub?.aiWork?.capabilities || []" :key="c.id" class="cap">
                <b>{{ c.name }}</b>
                <span class="muted">{{ c.description }}</span>
              </div>
            </div>
          </section>
        </div>
      </el-tab-pane>

      <!-- 投入排行 -->
      <el-tab-pane label="投入排行" name="engagement">
        <div v-loading="hubLoading" class="waterfall">
          <DashboardRankCard title="人员工时" :top-n="20" :subtitle="hub?.boards?.hoursLabel" :rows="asRows(hub?.boards?.hours)" />
          <DashboardRankCard title="人员日报" :top-n="20" :subtitle="hub?.boards?.reportsLabel" :rows="asRows(hub?.boards?.reports)" />
          <DashboardRankCard title="部门工时" :top-n="20" :rows="asRows(hub?.boards?.deptHours)" />
          <DashboardRankCard title="部门日报" :top-n="20" :rows="asRows(hub?.boards?.deptReports)" />
        </div>
      </el-tab-pane>

      <!-- 产出排行 -->
      <el-tab-pane label="产出排行" name="output">
        <div v-loading="hubLoading" class="waterfall">
          <DashboardRankCard title="人员任务数" :top-n="20" :rows="asRows(hub?.boards?.userTaskCount)" />
          <DashboardRankCard title="人员完成率" :top-n="20" :rows="asRows(hub?.boards?.userTaskRate)" />
          <DashboardRankCard title="人员逾期" :top-n="20" :rows="asRows(hub?.boards?.userOverdue)" empty-text="暂无逾期" />
          <DashboardRankCard title="部门任务数" :top-n="20" :rows="asRows(hub?.boards?.deptTaskCount)" />
          <DashboardRankCard title="部门完成率" :top-n="20" :rows="asRows(hub?.boards?.deptTaskRate)" />
          <DashboardRankCard title="项目任务数" :top-n="20" :rows="asRows(hub?.boards?.projectTaskCount)" />
          <DashboardRankCard title="项目完成率" :top-n="20" :rows="asRows(hub?.boards?.projectTaskRate)" />
          <DashboardRankCard title="项目逾期" :top-n="20" :rows="asRows(hub?.boards?.projectOverdue)" empty-text="暂无逾期" />
        </div>
      </el-tab-pane>

      <!-- 趋势下钻 -->
      <el-tab-pane label="趋势分析" name="trends">
        <div class="panel trend-drill">
          <div class="drill-bar">
            <el-radio-group v-model="trendScope" size="small" @change="onTrendScope">
              <el-radio-button value="user">人员</el-radio-button>
              <el-radio-button value="dept">部门</el-radio-button>
              <el-radio-button value="project">项目</el-radio-button>
            </el-radio-group>
            <el-select
              v-model="trendId"
              size="small"
              filterable
              clearable
              placeholder="选择对象"
              style="width: 240px"
              @change="loadEntityTrend"
            >
              <el-option v-for="o in trendOptions" :key="o.id" :label="o.name" :value="o.id" />
            </el-select>
            <el-radio-group v-model="trendGrain" size="small" @change="loadEntityTrend">
              <el-radio-button value="week">按周</el-radio-button>
              <el-radio-button value="month">按月</el-radio-button>
            </el-radio-group>
          </div>
          <p class="muted tip-block">
            选中对象后看工时投入与任务完成趋势。同一口径后续会放到个人 / 部门 / 项目工作台，让每个人对照自己的镜子。
          </p>
          <div v-loading="trendLoading">
            <TrendChart
              v-if="entityTrend"
              :title="trendTitle"
              :subtitle="trendGrain === 'week' ? '近 12 周' : '近 12 月'"
              :labels="entityTrend.labels || []"
              :series="entityTrend.series || []"
            />
            <div v-else class="muted empty-block">请选择人员、部门或项目查看趋势</div>
          </div>
        </div>
        <div v-loading="hubLoading" class="panel" style="margin-top: 12px">
          <TrendChart
            title="公司对照趋势"
            :subtitle="mode === 'week' ? '近 12 周全公司' : '近 12 月全公司'"
            :labels="hub?.trends?.labels || []"
            :series="hub?.trends?.series || []"
          />
        </div>
      </el-tab-pane>

      <!-- AI 排行 -->
      <el-tab-pane label="AI排行" name="ai">
        <div class="muted tip-block">已发布的 AI 综合评估（与上方周期类型一致：周看周榜，月看月榜）。</div>
        <div v-loading="hubLoading" class="waterfall">
          <DashboardRankCard title="部门评估" :top-n="20" :subtitle="hub?.aiRanks?.periodKey" :rows="asRows(hub?.aiRanks?.depts)" />
          <DashboardRankCard title="项目评估" :top-n="20" :subtitle="hub?.aiRanks?.periodKey" :rows="asRows(hub?.aiRanks?.projects)" />
          <DashboardRankCard title="个人评估" :top-n="20" :subtitle="hub?.aiRanks?.periodKey" :rows="asRows(hub?.aiRanks?.users)" />
        </div>
      </el-tab-pane>

      <!-- AI 工作明细 -->
      <el-tab-pane label="AI工作明细" name="ai-work">
        <div v-loading="hubLoading" class="page-card">
          <div class="card-title">本期 AI 调用分布</div>
          <el-table :data="hub?.aiWork?.byPrompt || []" size="small" empty-text="本期暂无调用记录">
            <el-table-column type="index" width="46" />
            <el-table-column label="能力/提示词" min-width="200">
              <template #default="{ row }">
                <div>{{ row.description || row.promptName }}</div>
                <div class="muted mono">{{ row.promptName }}</div>
              </template>
            </el-table-column>
            <el-table-column label="次数" prop="count" width="80" sortable />
            <el-table-column label="群侧相关" width="90">
              <template #default="{ row }">
                <el-tag v-if="row.groupish" size="small" type="success" effect="plain">是</el-tag>
                <span v-else class="muted">—</span>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>

      <!-- 明细表 -->
      <el-tab-pane label="明细表" name="detail">
        <div class="page-card dash-toolbar">
          <el-radio-group v-model="period" size="small" @change="loadDetail">
            <el-radio-button value="week">本周</el-radio-button>
            <el-radio-button value="month">本月</el-radio-button>
            <el-radio-button value="quarter">本季度</el-radio-button>
          </el-radio-group>
          <el-radio-group v-model="scope" size="small" @change="loadDetail">
            <el-radio-button value="dept">按部门</el-radio-button>
            <el-radio-button value="project">按项目</el-radio-button>
            <el-radio-button value="user">按人员</el-radio-button>
          </el-radio-group>
          <span class="muted dash-tip">任务完成率/逾期为全量口径；日报数与工时为{{ detail?.periodLabel || '本期' }}数据</span>
          <el-button text type="primary" size="small" :loading="detailLoading" @click="loadDetail">刷新</el-button>
        </div>

        <div class="page-card" v-loading="detailLoading">
          <div v-if="!rows.length && !detailLoading" class="muted empty">当前范围内暂无数据</div>

          <el-table v-if="scope === 'dept' && rows.length" :data="sorted" size="small" :default-sort="{ prop: 'taskTotal', order: 'descending' }">
            <el-table-column type="index" label="#" width="46" :index="(i: number) => i + 1" />
            <el-table-column label="部门" prop="name" min-width="120" sortable>
              <template #default="{ row }">
                <a class="dash-link" @click="$router.push('/departments')">{{ row.name }}</a>
              </template>
            </el-table-column>
            <el-table-column label="负责人" prop="sub" width="90" show-overflow-tooltip />
            <el-table-column label="项目" prop="projectCount" width="64" sortable />
            <el-table-column label="成员" prop="memberCount" width="64" sortable />
            <el-table-column label="任务完成率" sortable :sort-by="(r: any) => r.taskTotal ? r.taskDone / r.taskTotal : -1" min-width="150">
              <template #default="{ row }">
                <div class="bar-wrap">
                  <div class="bar-track"><div class="bar bar-blue" :style="{ width: pct(row) + '%' }"></div></div>
                  <span class="bar-num">{{ row.taskTotal ? pct(row) + '%' : '—' }}<i class="muted">（{{ row.taskDone }}/{{ row.taskTotal }}）</i></span>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="逾期" prop="taskOverdue" width="70" sortable>
              <template #default="{ row }">
                <span :class="{ 'dash-danger': row.taskOverdue > 0 }">{{ row.taskOverdue }}</span>
              </template>
            </el-table-column>
            <el-table-column label="日报数" prop="reportCount" width="76" sortable />
            <el-table-column label="工时" prop="hours" width="76" sortable>
              <template #default="{ row }">{{ row.hours ? row.hours + 'h' : '—' }}</template>
            </el-table-column>
          </el-table>

          <el-table v-if="scope === 'project' && rows.length" :data="sorted" size="small">
            <el-table-column type="index" label="#" width="46" :index="(i: number) => i + 1" />
            <el-table-column label="项目" prop="name" min-width="140" sortable>
              <template #default="{ row }">
                <a class="dash-link" @click="$router.push('/projects/' + row.id)">{{ row.name }}</a>
              </template>
            </el-table-column>
            <el-table-column label="负责人" prop="sub" width="90" show-overflow-tooltip />
            <el-table-column label="关联部门" prop="projectCount" min-width="110" show-overflow-tooltip />
            <el-table-column label="成员" prop="memberCount" width="64" sortable />
            <el-table-column label="任务完成率" sortable :sort-by="(r: any) => r.taskTotal ? r.taskDone / r.taskTotal : -1" min-width="150">
              <template #default="{ row }">
                <div class="bar-wrap">
                  <div class="bar-track"><div class="bar bar-blue" :style="{ width: pct(row) + '%' }"></div></div>
                  <span class="bar-num">{{ row.taskTotal ? pct(row) + '%' : '—' }}<i class="muted">（{{ row.taskDone }}/{{ row.taskTotal }}）</i></span>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="逾期" prop="taskOverdue" width="70" sortable />
            <el-table-column label="日报数" prop="reportCount" width="76" sortable />
            <el-table-column label="工时" prop="hours" width="76" sortable>
              <template #default="{ row }">{{ row.hours ? row.hours + 'h' : '—' }}</template>
            </el-table-column>
          </el-table>

          <el-table v-if="scope === 'user' && rows.length" :data="sorted" size="small">
            <el-table-column type="index" label="#" width="46" :index="(i: number) => i + 1" />
            <el-table-column label="成员" prop="name" min-width="120" sortable>
              <template #default="{ row }">
                <a class="dash-link" @click="$router.push('/members/' + row.id)">{{ row.name }}</a>
              </template>
            </el-table-column>
            <el-table-column label="部门" prop="sub" width="110" show-overflow-tooltip />
            <el-table-column label="任务完成" sortable :sort-by="(r: any) => r.taskTotal ? r.taskDone / r.taskTotal : -1" min-width="150">
              <template #default="{ row }">
                <div class="bar-wrap">
                  <div class="bar-track"><div class="bar bar-blue" :style="{ width: pct(row) + '%' }"></div></div>
                  <span class="bar-num">{{ row.taskTotal ? pct(row) + '%' : '—' }}<i class="muted">（{{ row.taskDone }}/{{ row.taskTotal }}）</i></span>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="逾期" prop="taskOverdue" width="70" sortable />
            <el-table-column label="日报数" prop="reportCount" width="76" sortable />
            <el-table-column label="工时" prop="hours" width="76" sortable>
              <template #default="{ row }">{{ row.hours ? row.hours + 'h' : '—' }}</template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { statsApi } from '../api';
import DashboardRankCard from '../components/DashboardRankCard.vue';
import TrendChart from '../components/TrendChart.vue';
import type { RankRow } from '../components/rank-row';

const tab = ref('overview');
const mode = ref<'week' | 'month'>('month');
const weekKey = ref('');
const monthKey = ref('');
const hubLoading = ref(false);
const hub = ref<any>(null);

const scope = ref<'dept' | 'project' | 'user'>('dept');
const period = ref<'week' | 'month' | 'quarter'>('week');
const detailLoading = ref(false);
const detail = ref<any>(null);
const detailLoaded = ref(false);

const trendScope = ref<'user' | 'dept' | 'project'>('user');
const trendId = ref('');
const trendGrain = ref<'week' | 'month'>('week');
const trendLoading = ref(false);
const entityTrend = ref<any>(null);

const rows = computed<any[]>(() => detail.value?.rows ?? []);
const sorted = computed(() => [...rows.value].sort((a, b) => b.taskTotal - a.taskTotal));
const kpi = computed(() => hub.value?.kpi || {});

const weekOptions = computed(() => hub.value?.options?.weeks || []);
const monthOptions = computed(() => hub.value?.options?.months || []);

const kpiCards = computed(() => {
  const k = kpi.value;
  return [
    { key: 'head', label: '在职人数', value: k.headcount ?? 0, hint: `${k.deptCount ?? 0} 部门 · ${k.projectCount ?? 0} 项目`, tone: 'ink' },
    { key: 'hours', label: '本期总工时', value: `${k.totalHours ?? 0}h`, hint: `有工时 ${k.hoursPeople ?? 0} 人 · 人均 ${k.avgHours ?? 0}h`, tone: 'blue' },
    { key: 'cov', label: '投入覆盖率', value: `${k.hoursCoverage ?? 0}%`, hint: '有工时人数 / 在职', tone: 'teal' },
    { key: 'rep', label: '本期日报', value: k.reportCount ?? 0, hint: `${k.reportPeople ?? 0} 人填写 · 人均 ${k.avgReports ?? 0} 篇`, tone: 'green' },
    { key: 'prog', label: '进展产出', value: k.progressUpdates ?? 0, hint: `覆盖 ${k.projectsTouched ?? 0} 个项目`, tone: 'mint' },
    { key: 'ai', label: 'AI 调用', value: k.aiCalls ?? 0, hint: `群侧约 ${k.groupishCalls ?? 0} 次`, tone: 'violet' },
    { key: 'rate', label: '任务完成率', value: `${k.taskRate ?? 0}%`, hint: '实时快照', tone: 'blue' },
    { key: 'over', label: '逾期末完成', value: k.taskOverdue ?? 0, hint: '需关注风险', tone: 'warn' },
  ];
});

const trendOptions = computed(() => {
  const p = hub.value?.pickers;
  if (trendScope.value === 'user') return p?.users || [];
  if (trendScope.value === 'dept') return p?.depts || [];
  return p?.projects || [];
});

const trendTitle = computed(() => {
  const name = trendOptions.value.find((o: any) => o.id === trendId.value)?.name || '';
  const sc = trendScope.value === 'user' ? '人员' : trendScope.value === 'dept' ? '部门' : '项目';
  return name ? `${sc}趋势 · ${name}` : `${sc}趋势`;
});

function asRows(list: any[] | undefined): RankRow[] {
  return (list || []).map((r) => ({
    rank: r.rank,
    name: r.name,
    sub: r.sub,
    value: r.value,
  }));
}

function pct(row: any) {
  if (!row.taskTotal) return 0;
  return Math.round((row.taskDone / row.taskTotal) * 100);
}

async function loadHub() {
  hubLoading.value = true;
  try {
    const opts: { mode: 'week' | 'month'; week?: string; month?: string } = { mode: mode.value };
    if (mode.value === 'week' && weekKey.value) opts.week = weekKey.value;
    if (mode.value === 'month' && monthKey.value) opts.month = monthKey.value;
    const data = await statsApi.hub(opts);
    hub.value = data;
    if (!weekKey.value && data?.defaults?.week) weekKey.value = data.defaults.week;
    if (!monthKey.value && data?.defaults?.month) monthKey.value = data.defaults.month;
    // 与当前选择对齐（服务端可能回落默认）
    if (mode.value === 'week' && data?.key) weekKey.value = data.key;
    if (mode.value === 'month' && data?.key) monthKey.value = data.key;
  } catch {
    hub.value = null;
  } finally {
    hubLoading.value = false;
  }
}

function onModeChange() {
  loadHub();
}

async function loadDetail() {
  detailLoading.value = true;
  try {
    detail.value = await statsApi.dashboard(scope.value, period.value);
    detailLoaded.value = true;
  } catch {
    detail.value = { rows: [] };
  } finally {
    detailLoading.value = false;
  }
}

function onTrendScope() {
  trendId.value = '';
  entityTrend.value = null;
  const first = trendOptions.value[0];
  if (first) {
    trendId.value = first.id;
    loadEntityTrend();
  }
}

async function loadEntityTrend() {
  if (!trendId.value) {
    entityTrend.value = null;
    return;
  }
  trendLoading.value = true;
  try {
    entityTrend.value = await statsApi.trends({
      scope: trendScope.value,
      id: trendId.value,
      grain: trendGrain.value,
      n: 12,
    });
  } catch {
    entityTrend.value = null;
  } finally {
    trendLoading.value = false;
  }
}

function onTabChange(name: string | number) {
  const n = String(name);
  if (n === 'detail' && !detailLoaded.value) loadDetail();
  if (n === 'trends' && !trendId.value) onTrendScope();
}

onMounted(loadHub);
</script>

<style scoped>
.dash-page {
  --dash-ink: #0f1c2e;
  --dash-blue: #2f6fed;
  --dash-teal: #0d9488;
  --dash-green: #12b886;
  --dash-violet: #7048e8;
  --dash-warn: #e8590c;
}
.page-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.head-desc {
  font-size: 12px;
  margin-top: 2px;
}
.head-right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.overview {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* Hero */
.hero {
  position: relative;
  border-radius: 18px;
  overflow: hidden;
  color: #e8eef8;
  min-height: 280px;
}
.hero-bg {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(900px 280px at 12% -10%, rgba(47, 111, 237, 0.55), transparent 55%),
    radial-gradient(700px 240px at 88% 0%, rgba(13, 148, 136, 0.35), transparent 50%),
    linear-gradient(145deg, #0b1628 0%, #132844 48%, #0f2f3a 100%);
}
.hero-bg::after {
  content: '';
  position: absolute;
  inset: 0;
  background-image: linear-gradient(rgba(255, 255, 255, 0.03) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.03) 1px, transparent 1px);
  background-size: 28px 28px;
  mask-image: linear-gradient(180deg, #000 40%, transparent);
  pointer-events: none;
}
.hero-inner {
  position: relative;
  padding: 22px 22px 16px;
}
.hero-top {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 18px;
}
.hero-eyebrow {
  font-size: 11px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: rgba(232, 238, 248, 0.55);
  margin-bottom: 6px;
}
.hero-title {
  margin: 0;
  font-size: 28px;
  font-weight: 780;
  letter-spacing: -0.02em;
  line-height: 1.15;
}
.hero-sub {
  margin: 8px 0 0;
  font-size: 13px;
  color: rgba(232, 238, 248, 0.72);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.pill {
  display: inline-flex;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  background: rgba(255, 255, 255, 0.1);
  border: 1px solid rgba(255, 255, 255, 0.12);
}
.pill.live {
  background: rgba(18, 184, 134, 0.2);
  border-color: rgba(18, 184, 134, 0.35);
  color: #9ff0d0;
}
.hero-live {
  min-width: 160px;
  padding: 12px 14px;
  border-radius: 14px;
  background: rgba(232, 89, 12, 0.12);
  border: 1px solid rgba(232, 89, 12, 0.28);
  backdrop-filter: blur(6px);
}
.live-label {
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #ffd8a8;
  margin-bottom: 4px;
}
.live-num {
  font-size: 36px;
  font-weight: 800;
  line-height: 1;
  color: #ffc078;
}
.live-cap {
  font-size: 13px;
  margin-top: 2px;
}
.live-meta {
  margin-top: 8px;
  font-size: 12px;
  color: rgba(232, 238, 248, 0.65);
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(128px, 1fr));
  gap: 10px;
}
.kpi {
  padding: 12px 12px 10px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.08);
  backdrop-filter: blur(4px);
}
.kpi-val {
  font-size: 22px;
  font-weight: 780;
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}
.kpi-label {
  margin-top: 4px;
  font-size: 12px;
  color: rgba(232, 238, 248, 0.7);
}
.kpi-hint {
  margin-top: 4px;
  font-size: 11px;
  color: rgba(232, 238, 248, 0.45);
}
.kpi[data-tone='warn'] {
  background: rgba(232, 89, 12, 0.14);
  border-color: rgba(232, 89, 12, 0.25);
}
.kpi[data-tone='teal'] .kpi-val,
.kpi[data-tone='green'] .kpi-val,
.kpi[data-tone='mint'] .kpi-val {
  color: #9ff0d0;
}
.kpi[data-tone='violet'] .kpi-val {
  color: #d0bfff;
}
.kpi[data-tone='blue'] .kpi-val {
  color: #a5d8ff;
}
.hero-note {
  margin: 12px 0 0;
  font-size: 11px;
  color: rgba(232, 238, 248, 0.42);
}

.panel {
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 14px;
  padding: 14px 16px;
}
.trend-panel {
  padding-bottom: 10px;
}
.sec-hd {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}
.sec-hd h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}
.split {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}
@media (max-width: 960px) {
  .split {
    grid-template-columns: 1fr;
  }
}
.mini-grid,
.waterfall {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
  align-items: stretch;
}
.ai-stats {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}
.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border-radius: 10px;
  background: #f5f7fa;
}
.stat b {
  font-size: 22px;
  line-height: 1.2;
}
.stat span {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.caps {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 8px;
}
.cap {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 8px;
  background: #fafbfc;
  border: 1px solid var(--el-border-color-lighter);
  font-size: 13px;
}
.drill-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  margin-bottom: 8px;
}
.tip-block {
  font-size: 12px;
  line-height: 1.5;
  margin-bottom: 10px;
}
.empty-block {
  padding: 32px 0;
  text-align: center;
}
.card-title {
  font-weight: 600;
  font-size: 15px;
  margin-bottom: 10px;
}
.mono {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.dash-toolbar {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.dash-tip {
  font-size: 12px;
}
.dash-link {
  cursor: pointer;
  color: inherit;
}
.dash-link:hover {
  color: var(--el-color-primary);
}
.bar-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
}
.bar-track {
  flex: 1;
  height: 6px;
  border-radius: 3px;
  background: var(--el-fill-color-light);
  min-width: 50px;
  overflow: hidden;
}
.bar {
  height: 6px;
  border-radius: 3px;
}
.bar-blue {
  background: var(--el-color-primary);
}
.bar-num {
  font-size: 12px;
  white-space: nowrap;
}
.bar-num i {
  font-style: normal;
}
.dash-danger {
  color: var(--el-color-danger);
  font-weight: 500;
}
.muted {
  color: var(--el-text-color-secondary);
}
.empty {
  padding: 16px 0;
}
</style>
