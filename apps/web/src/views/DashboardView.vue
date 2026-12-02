<template>
  <div class="page">
    <div class="page-head">
      <div class="page-title">数据看板</div>
      <div class="head-right">
        <el-radio-group v-model="hubPeriod" size="small" @change="loadHub">
          <el-radio-button value="week">本周</el-radio-button>
          <el-radio-button value="month">本月</el-radio-button>
        </el-radio-group>
        <el-button text type="primary" size="small" :loading="hubLoading" @click="loadHub">刷新</el-button>
      </div>
    </div>

    <el-tabs v-model="tab" class="dash-tabs" @tab-change="onTabChange">
      <!-- ========== 概览瀑布流 ========== -->
      <el-tab-pane label="概览" name="overview">
        <div v-loading="hubLoading" class="waterfall">
          <!-- AI 工作统计 -->
          <div class="page-card ai-card">
            <div class="card-title">AI 工作统计 · {{ hub?.aiWork?.periodLabel || '' }}</div>
            <div class="ai-stats">
              <div class="stat">
                <b>{{ hub?.aiWork?.summary?.aiCalls ?? 0 }}</b>
                <span class="muted">AI 调用次数</span>
              </div>
              <div class="stat">
                <b>{{ hub?.aiWork?.summary?.groupishCalls ?? 0 }}</b>
                <span class="muted">群侧/汇总类调用</span>
              </div>
              <div class="stat">
                <b>{{ hub?.aiWork?.summary?.progressUpdates ?? 0 }}</b>
                <span class="muted">进展产出条数</span>
              </div>
              <div class="stat">
                <b>{{ hub?.aiWork?.summary?.projectsTouched ?? 0 }}</b>
                <span class="muted">覆盖项目数</span>
              </div>
            </div>
            <div class="muted tip">
              「群侧/汇总类」按提示词近似统计（进展总结、日报分析、催办等）；真正发群成功条数暂无独立日志，后续可补。
            </div>
            <div class="cap-title">AI 能干什么</div>
            <div class="caps">
              <div v-for="c in hub?.aiWork?.capabilities || []" :key="c.id" class="cap">
                <b>{{ c.name }}</b>
                <span class="muted">{{ c.description }}</span>
              </div>
            </div>
            <div v-if="(hub?.aiWork?.byPrompt || []).length" class="prompt-box">
              <div class="cap-title">本期调用分布（Top）</div>
              <div v-for="p in (hub?.aiWork?.byPrompt || []).slice(0, 8)" :key="p.promptName" class="prompt-row">
                <span class="pn">{{ p.description || p.promptName }}</span>
                <b>{{ p.count }}</b>
              </div>
            </div>
          </div>

          <DashboardRankCard
            title="部门任务数排行"
            :subtitle="hub?.periodLabel"
            :rows="asRows(hub?.boards?.deptTaskCount)"
            empty-text="暂无部门任务数据"
          />
          <DashboardRankCard
            title="部门任务完成率"
            :subtitle="hub?.periodLabel"
            :rows="asRows(hub?.boards?.deptTaskRate)"
            empty-text="暂无完成率数据"
          />
          <DashboardRankCard
            title="项目任务数排行"
            :subtitle="hub?.periodLabel + ' · 可见范围'"
            :rows="asRows(hub?.boards?.projectTaskCount)"
          />
          <DashboardRankCard
            title="项目任务完成率"
            :subtitle="hub?.periodLabel"
            :rows="asRows(hub?.boards?.projectTaskRate)"
          />
          <DashboardRankCard
            title="本周工时排行"
            :subtitle="hub?.boards?.hoursWeekLabel"
            :rows="asRows(hub?.boards?.hoursWeek)"
          />
          <DashboardRankCard
            title="本月工时排行"
            :subtitle="hub?.boards?.hoursMonthLabel"
            :rows="asRows(hub?.boards?.hoursMonth)"
          />
          <DashboardRankCard
            title="本周填日报次数"
            :subtitle="hub?.boards?.reportsWeekLabel"
            :rows="asRows(hub?.boards?.reportsWeek)"
          />
          <DashboardRankCard
            title="本月填日报次数"
            :subtitle="hub?.boards?.reportsMonthLabel"
            :rows="asRows(hub?.boards?.reportsMonth)"
          />
          <DashboardRankCard
            title="AI 个人评估（月）"
            :subtitle="hub?.aiRanks?.monthKey || '暂无已发布'"
            :rows="asRows(hub?.aiRanks?.monthUsers)"
            empty-text="本月尚未发布 AI 评估"
          />
          <DashboardRankCard
            title="AI 部门评估（月）"
            :subtitle="hub?.aiRanks?.monthKey || '暂无已发布'"
            :rows="asRows(hub?.aiRanks?.monthDepts)"
            empty-text="本月尚未发布部门评估"
          />
        </div>
      </el-tab-pane>

      <!-- ========== 人员 / 部门任务 ========== -->
      <el-tab-pane label="人员与部门" name="people">
        <div v-loading="hubLoading" class="waterfall">
          <DashboardRankCard title="人员任务数" :top-n="20" :rows="asRows(hub?.boards?.userTaskCount)" />
          <DashboardRankCard title="人员任务完成率" :top-n="20" :rows="asRows(hub?.boards?.userTaskRate)" />
          <DashboardRankCard title="部门任务数" :top-n="20" :rows="asRows(hub?.boards?.deptTaskCount)" />
          <DashboardRankCard title="部门任务完成率" :top-n="20" :rows="asRows(hub?.boards?.deptTaskRate)" />
        </div>
      </el-tab-pane>

      <!-- ========== 项目 ========== -->
      <el-tab-pane label="项目排行" name="projects">
        <div v-loading="hubLoading" class="waterfall">
          <DashboardRankCard title="项目任务数（公司可见范围）" :top-n="20" :rows="asRows(hub?.boards?.projectTaskCount)" />
          <DashboardRankCard title="项目任务完成率" :top-n="20" :rows="asRows(hub?.boards?.projectTaskRate)" />
          <DashboardRankCard
            title="AI 项目评估（月）"
            :subtitle="hub?.aiRanks?.monthKey"
            :top-n="20"
            :rows="asRows(hub?.aiRanks?.monthProjects)"
          />
          <DashboardRankCard
            title="AI 项目评估（周）"
            :subtitle="hub?.aiRanks?.weekKey"
            :top-n="20"
            :rows="asRows(hub?.aiRanks?.weekProjects)"
          />
        </div>
      </el-tab-pane>

      <!-- ========== 考勤 ========== -->
      <el-tab-pane label="考勤排行" name="attendance">
        <div v-loading="hubLoading" class="waterfall">
          <DashboardRankCard title="周度工时" :top-n="20" :subtitle="hub?.boards?.hoursWeekLabel" :rows="asRows(hub?.boards?.hoursWeek)" />
          <DashboardRankCard title="月度工时" :top-n="20" :subtitle="hub?.boards?.hoursMonthLabel" :rows="asRows(hub?.boards?.hoursMonth)" />
          <DashboardRankCard title="周度填日报次数" :top-n="20" :rows="asRows(hub?.boards?.reportsWeek)" />
          <DashboardRankCard title="月度填日报次数" :top-n="20" :rows="asRows(hub?.boards?.reportsMonth)" />
        </div>
      </el-tab-pane>

      <!-- ========== AI 排行 ========== -->
      <el-tab-pane label="AI排行" name="ai">
        <div class="muted tip-block">
          以下均为已发布的 AI 综合评估打分排行（人 / 部门 / 项目 · 月 / 周）。个人工作总结亦纳入个人总分排序。
        </div>
        <div v-loading="hubLoading" class="waterfall">
          <DashboardRankCard title="部门 · 月度" :top-n="20" :subtitle="hub?.aiRanks?.monthKey" :rows="asRows(hub?.aiRanks?.monthDepts)" />
          <DashboardRankCard title="部门 · 周度" :top-n="20" :subtitle="hub?.aiRanks?.weekKey" :rows="asRows(hub?.aiRanks?.weekDepts)" />
          <DashboardRankCard title="项目 · 月度" :top-n="20" :subtitle="hub?.aiRanks?.monthKey" :rows="asRows(hub?.aiRanks?.monthProjects)" />
          <DashboardRankCard title="项目 · 周度" :top-n="20" :subtitle="hub?.aiRanks?.weekKey" :rows="asRows(hub?.aiRanks?.weekProjects)" />
          <DashboardRankCard title="个人工作总结 · 月度" :top-n="20" :subtitle="hub?.aiRanks?.monthKey" :rows="asRows(hub?.aiRanks?.monthUsers)" />
          <DashboardRankCard title="个人工作总结 · 周度" :top-n="20" :subtitle="hub?.aiRanks?.weekKey" :rows="asRows(hub?.aiRanks?.weekUsers)" />
        </div>
      </el-tab-pane>

      <!-- ========== AI 工作明细 ========== -->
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
          <div class="cap-title" style="margin-top: 16px">能力清单</div>
          <div class="caps flat">
            <div v-for="c in hub?.aiWork?.capabilities || []" :key="c.id" class="cap">
              <b>{{ c.name }}</b>
              <span class="muted">{{ c.description }}</span>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <!-- ========== 明细表（原看板） ========== -->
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
import type { RankRow } from '../components/rank-row';

const tab = ref('overview');
const hubPeriod = ref<'week' | 'month'>('month');
const hubLoading = ref(false);
const hub = ref<any>(null);

const scope = ref<'dept' | 'project' | 'user'>('dept');
const period = ref<'week' | 'month' | 'quarter'>('week');
const detailLoading = ref(false);
const detail = ref<any>(null);
const detailLoaded = ref(false);

const rows = computed<any[]>(() => detail.value?.rows ?? []);
const sorted = computed(() => [...rows.value].sort((a, b) => b.taskTotal - a.taskTotal));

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
    hub.value = await statsApi.hub(hubPeriod.value);
  } catch {
    hub.value = null;
  } finally {
    hubLoading.value = false;
  }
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

function onTabChange(name: string | number) {
  if (String(name) === 'detail' && !detailLoaded.value) loadDetail();
}

onMounted(loadHub);
</script>

<style scoped>
.page-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.head-right {
  display: flex;
  align-items: center;
  gap: 10px;
}
.waterfall {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 12px;
  align-items: stretch;
}
.ai-card {
  grid-column: 1 / -1;
}
@media (min-width: 1100px) {
  .ai-card {
    grid-column: span 2;
  }
}
.card-title {
  font-weight: 600;
  font-size: 15px;
  margin-bottom: 10px;
}
.ai-stats {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 10px;
  margin-bottom: 10px;
}
.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #f5f7fa;
}
.stat b {
  font-size: 22px;
  line-height: 1.2;
}
.tip,
.tip-block {
  font-size: 12px;
  line-height: 1.5;
  margin-bottom: 10px;
}
.cap-title {
  font-size: 13px;
  font-weight: 600;
  margin: 10px 0 6px;
}
.caps {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 8px;
}
.caps.flat {
  margin-top: 8px;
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
.prompt-box {
  margin-top: 12px;
}
.prompt-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 0;
  border-bottom: 1px dashed var(--el-border-color-extra-light);
  font-size: 13px;
}
.pn {
  flex: 1;
  min-width: 0;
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
