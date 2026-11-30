<template>
  <div class="page">
    <div class="page-title">管理工作</div>

    <el-tabs v-model="tab" class="mgmt-tabs">
      <el-tab-pane label="人员到岗" name="attendance">
        <div class="page-card att-card">
          <div class="att-toolbar">
            <div class="att-left">
              <el-button-group>
                <el-button :disabled="loading" @click="shiftMonth(-1)">上月</el-button>
                <el-button :disabled="loading || isCurrentMonth" @click="shiftMonth(1)">下月</el-button>
              </el-button-group>
              <el-date-picker
                v-model="month"
                type="month"
                value-format="YYYY-MM"
                :clearable="false"
                :disabled="loading"
                placeholder="选择月份"
                class="att-month"
                @change="load"
              />
              <el-button :disabled="loading || isCurrentMonth" @click="goThisMonth">本月</el-button>
            </div>
            <div class="att-right">
              <el-radio-group v-model="view" size="small">
                <el-radio-button value="calendar">月历</el-radio-button>
                <el-radio-button value="list">列表</el-radio-button>
                <el-radio-button value="timeline">时间轴</el-radio-button>
              </el-radio-group>
            </div>
          </div>

          <div class="att-summary muted">
            <template v-if="data">
              {{ data.month }} · 有工时日报
              <b>{{ activeDayCount }}</b> 天 · 人次
              <b>{{ data.monthCount }}</b> · 合计工时
              <b>{{ data.monthHours }}</b> 小时
              <span class="att-hint">口径：已发布日报且工时 &gt; 0</span>
            </template>
            <template v-else>加载中…</template>
          </div>

          <div v-loading="loading">
            <!-- 月历 -->
            <div v-if="view === 'calendar'" class="cal">
              <div v-for="w in WEEKDAYS" :key="'h-' + w" class="cal-head muted">{{ w }}</div>
              <div
                v-for="(cell, i) in calendarCells"
                :key="'c-' + i"
                class="cal-cell"
                :class="{
                  empty: !cell,
                  today: cell?.date === data?.today,
                  active: cell && cell.count > 0,
                  selected: cell && selectedDate === cell.date,
                }"
                @click="cell && openDay(cell)"
              >
                <template v-if="cell">
                  <div class="cal-day">{{ Number(cell.date.slice(-2)) }}</div>
                  <div class="cal-count" :class="{ zero: !cell.count }">
                    {{ cell.count ? `${cell.count} 人` : '—' }}
                  </div>
                  <el-tooltip
                    v-if="cell.count"
                    placement="top"
                    :show-after="200"
                    :content="peopleTip(cell)"
                  >
                    <div class="cal-names">{{ namesPreview(cell) }}</div>
                  </el-tooltip>
                  <div v-else class="cal-names muted">无到岗</div>
                </template>
              </div>
            </div>

            <!-- 列表 -->
            <el-table v-else-if="view === 'list'" :data="activeDays" size="small" stripe empty-text="本月暂无到岗记录">
              <el-table-column label="日期" width="120">
                <template #default="{ row }">
                  <span :class="{ 'is-today': row.date === data?.today }">{{ row.date }}</span>
                  <el-tag v-if="row.date === data?.today" size="small" type="primary" effect="plain" class="today-tag">今天</el-tag>
                </template>
              </el-table-column>
              <el-table-column label="人数" width="80" prop="count" />
              <el-table-column label="合计工时" width="100">
                <template #default="{ row }">{{ row.totalHours }} h</template>
              </el-table-column>
              <el-table-column label="名单" min-width="280">
                <template #default="{ row }">
                  <el-tooltip placement="top" :show-after="200" :content="peopleTip(row)">
                    <div class="list-names">
                      <el-tag
                        v-for="p in row.people.slice(0, 8)"
                        :key="p.id"
                        size="small"
                        effect="plain"
                        class="name-tag"
                        @click="$router.push('/members/' + p.id)"
                      >
                        {{ p.name }} {{ p.hours }}h
                      </el-tag>
                      <el-tag v-if="row.people.length > 8" size="small" type="info" effect="plain">
                        +{{ row.people.length - 8 }}
                      </el-tag>
                    </div>
                  </el-tooltip>
                </template>
              </el-table-column>
              <el-table-column label="操作" width="90" fixed="right">
                <template #default="{ row }">
                  <el-button size="small" text type="primary" @click="openDay(row)">明细</el-button>
                </template>
              </el-table-column>
            </el-table>

            <!-- 时间轴 -->
            <div v-else class="tl">
              <div v-if="!activeDays.length" class="muted empty">本月暂无到岗记录</div>
              <div v-for="row in activeDays" :key="row.date" class="tl-item" @click="openDay(row)">
                <div class="tl-rail">
                  <span class="tl-dot" :class="{ today: row.date === data?.today }" />
                  <span class="tl-line" />
                </div>
                <div class="tl-body">
                  <div class="tl-head">
                    <b :class="{ 'is-today': row.date === data?.today }">{{ row.date }}</b>
                    <el-tag size="small" type="success" effect="plain">{{ row.count }} 人</el-tag>
                    <el-tag size="small" type="info" effect="plain">{{ row.totalHours }} h</el-tag>
                    <el-tag v-if="row.date === data?.today" size="small" type="primary" effect="plain">今天</el-tag>
                  </div>
                  <el-tooltip placement="top" :show-after="200" :content="peopleTip(row)">
                    <div class="tl-people">
                      <span v-for="p in row.people" :key="p.id" class="tl-chip" @click.stop="$router.push('/members/' + p.id)">
                        {{ p.name }}<i>{{ p.hours }}h</i>
                      </span>
                    </div>
                  </el-tooltip>
                </div>
              </div>
            </div>
          </div>
        </div>
      </el-tab-pane>
    </el-tabs>

    <!-- 单日明细 -->
    <el-drawer v-model="dayVisible" :title="selectedDate ? `${selectedDate} 到岗明细` : '到岗明细'" size="min(480px, 96vw)">
      <template v-if="selectedDay">
        <div class="day-meta muted">
          {{ selectedDay.count }} 人 · 合计 {{ selectedDay.totalHours }} 小时
        </div>
        <el-table :data="selectedDay.people" size="small" empty-text="无人到岗">
          <el-table-column label="姓名" min-width="100">
            <template #default="{ row }">
              <a class="name-link" @click="$router.push('/members/' + row.id)">{{ row.name }}</a>
            </template>
          </el-table-column>
          <el-table-column label="部门" min-width="120">
            <template #default="{ row }">{{ row.departmentName || '—' }}</template>
          </el-table-column>
          <el-table-column label="工时" width="80">
            <template #default="{ row }">{{ row.hours }} h</template>
          </el-table-column>
        </el-table>
      </template>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { mgmtApi } from '../api';

type Person = { id: string; name: string; hours: number; departmentName: string | null };
type Day = { date: string; count: number; totalHours: number; people: Person[] };
type AttendancePayload = {
  month: string;
  today: string;
  dayCount: number;
  monthCount: number;
  monthHours: number;
  days: Day[];
};

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

const tab = ref('attendance');
const view = ref<'calendar' | 'list' | 'timeline'>('calendar');
const month = ref(thisMonth());
const data = ref<AttendancePayload | null>(null);
const loading = ref(false);
const selectedDate = ref('');
const dayVisible = ref(false);

function thisMonth() {
  const d = new Date();
  // 展示层用本机日期即可；接口按北京月聚合，管理员基本都在国内时区
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

const isCurrentMonth = computed(() => month.value === thisMonth());
const activeDays = computed(() => (data.value?.days || []).filter((d) => d.count > 0));
const activeDayCount = computed(() => activeDays.value.length);
const selectedDay = computed(() => data.value?.days.find((d) => d.date === selectedDate.value) || null);

/** 月历格子：按周一为首补齐前后空白 */
const calendarCells = computed(() => {
  const days = data.value?.days || [];
  if (!days.length) return [] as (Day | null)[];
  const first = days[0].date;
  const [y, m, d] = first.split('-').map(Number);
  const dow = (new Date(y, m - 1, d).getDay() + 6) % 7; // 0=周一
  const cells: (Day | null)[] = Array.from({ length: dow }, () => null);
  cells.push(...days);
  while (cells.length % 7) cells.push(null);
  return cells;
});

function namesPreview(day: Day) {
  if (!day.people.length) return '';
  const names = day.people.map((p) => p.name);
  if (names.length <= 3) return names.join('、');
  return `${names.slice(0, 2).join('、')} 等${names.length}人`;
}

function peopleTip(day: Day) {
  if (!day.people.length) return '无人到岗';
  return day.people.map((p) => `${p.name} ${p.hours}h`).join(' · ');
}

function openDay(day: Day) {
  selectedDate.value = day.date;
  dayVisible.value = true;
}

function shiftMonth(delta: number) {
  const [y, m] = month.value.split('-').map(Number);
  const dt = new Date(y, m - 1 + delta, 1);
  month.value = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
  load();
}

function goThisMonth() {
  month.value = thisMonth();
  load();
}

async function load() {
  loading.value = true;
  try {
    data.value = await mgmtApi.attendance(month.value);
  } catch {
    ElMessage.error('到岗数据加载失败');
    data.value = null;
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<style scoped>
.mgmt-tabs :deep(.el-tabs__header) {
  margin-bottom: 12px;
}
.att-card {
  padding-bottom: 8px;
}
.att-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.att-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.att-month {
  width: 140px;
}
.att-summary {
  margin: 12px 0 14px;
  font-size: 13px;
  line-height: 1.5;
}
.att-summary b {
  color: #303133;
  font-weight: 600;
}
.att-hint {
  margin-left: 8px;
  opacity: 0.75;
}
.cal {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 6px;
}
.cal-head {
  text-align: center;
  font-size: 12px;
  padding: 4px 0;
}
.cal-cell {
  min-height: 88px;
  border: 1px solid #e8eef6;
  border-radius: 10px;
  padding: 8px;
  background: #fff;
  cursor: pointer;
  transition: border-color 0.12s, box-shadow 0.12s;
}
.cal-cell.empty {
  background: #f7f9fc;
  border-color: transparent;
  cursor: default;
}
.cal-cell.active {
  border-color: #b7d0f5;
  background: #f5f9ff;
}
.cal-cell.today {
  box-shadow: inset 0 0 0 1px #1b4fa8;
}
.cal-cell.selected {
  border-color: #1b4fa8;
}
.cal-cell:not(.empty):hover {
  border-color: #9dbdf0;
}
.cal-day {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
}
.cal-count {
  margin-top: 4px;
  font-size: 16px;
  font-weight: 700;
  color: #1b4fa8;
}
.cal-count.zero {
  font-size: 13px;
  font-weight: 500;
  color: #c0c4cc;
}
.cal-names {
  margin-top: 6px;
  font-size: 12px;
  color: #606266;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.list-names {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.name-tag {
  cursor: pointer;
}
.is-today {
  color: #1b4fa8;
  font-weight: 600;
}
.today-tag {
  margin-left: 6px;
}
.tl {
  display: flex;
  flex-direction: column;
  gap: 0;
}
.tl-item {
  display: flex;
  gap: 12px;
  cursor: pointer;
}
.tl-rail {
  width: 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.tl-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #1b4fa8;
  margin-top: 6px;
  flex: 0 0 auto;
}
.tl-dot.today {
  box-shadow: 0 0 0 3px rgba(27, 79, 168, 0.2);
}
.tl-line {
  flex: 1;
  width: 2px;
  background: #e4eaf2;
  margin: 4px 0 0;
}
.tl-item:last-child .tl-line {
  display: none;
}
.tl-body {
  flex: 1;
  min-width: 0;
  padding: 0 0 18px;
}
.tl-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.tl-people {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tl-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #eef4ff;
  color: #1b4fa8;
  font-size: 12px;
}
.tl-chip i {
  font-style: normal;
  color: #6b849f;
}
.empty {
  padding: 24px 0;
  text-align: center;
}
.day-meta {
  margin-bottom: 12px;
}
.name-link {
  color: #1b4fa8;
  cursor: pointer;
}
.name-link:hover {
  text-decoration: underline;
}
</style>
