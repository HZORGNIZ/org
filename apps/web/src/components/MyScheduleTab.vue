<template>
  <div class="sched">
    <div class="page-card sched-head">
      <div class="sched-nav">
        <el-radio-group v-model="view" size="small" @change="onViewChange">
          <el-radio-button value="week">周时间轴</el-radio-button>
          <el-radio-button value="month">月历</el-radio-button>
          <el-radio-button value="day">单日</el-radio-button>
        </el-radio-group>
        <template v-if="view === 'week'">
          <el-button size="small" @click="shiftWeek(-1)">‹</el-button>
          <b class="sched-label">{{ weekLabel }}</b>
          <el-button size="small" @click="shiftWeek(1)">›</el-button>
          <el-button v-if="!weekIsCurrent" size="small" text type="primary" @click="goThisWeek">本周</el-button>
        </template>
        <template v-else-if="view === 'month'">
          <el-button size="small" @click="shiftMonth(-1)">‹</el-button>
          <b class="sched-label">{{ monthStr }}</b>
          <el-button size="small" @click="shiftMonth(1)">›</el-button>
          <el-button v-if="monthStr !== today.slice(0, 7)" size="small" text type="primary" @click="goThisMonth">本月</el-button>
        </template>
        <template v-else>
          <el-button size="small" @click="shiftDay(-1)">‹</el-button>
          <el-date-picker v-model="dateStr" type="date" value-format="YYYY-MM-DD" :clearable="false" style="width: 150px" @change="loadDay" />
          <el-button size="small" @click="shiftDay(1)">›</el-button>
          <el-button v-if="dateStr !== today" size="small" text type="primary" @click="goToday">今天</el-button>
        </template>
      </div>
      <el-button type="primary" size="small" @click="openAdd()">＋ 添加事项</el-button>
    </div>
    <div class="muted sched-tip">只记事项与外出；会议/预约/任务截止会自动出现。左右滑动看每天安排。</div>

    <!-- 周时间轴：横向滚动，每天一列事项列表 -->
    <div v-if="view === 'week'" class="page-card" v-loading="weekLoading">
      <div class="tl-scroll">
        <div
          v-for="d in weekCols"
          :key="d.date"
          class="tl-day"
          :class="{ today: d.date === today }"
        >
          <div class="tl-day-hd" @click="goDay(d.date)">
            <div>
              <b>{{ Number(d.date.slice(8)) }}</b>
              <span class="muted">{{ d.weekday }}</span>
              <el-tag v-if="d.date === today" size="small" type="success" effect="plain">今天</el-tag>
            </div>
            <span class="muted">{{ d.items.length }} 项</span>
          </div>
          <div class="tl-list">
            <div v-if="!d.items.length" class="tl-empty muted">暂无事项</div>
            <button
              v-for="it in d.items"
              :key="it.key"
              type="button"
              class="tl-item"
              :class="'ti-' + it.cls"
              @click="onItemClick(it, d.date)"
            >
              <span class="tl-time">{{ it.time || '全天' }}</span>
              <span class="tl-title">{{ it.title }}</span>
              <span v-if="it.statusCn" class="tl-status">{{ it.statusCn }}</span>
              <span v-if="it.note" class="tl-note muted">{{ it.note }}</span>
            </button>
            <el-button class="tl-add" size="small" text type="primary" @click="openAdd(d.date)">＋ 添加</el-button>
          </div>
        </div>
      </div>
      <div class="sched-legend">
        <span><i class="dot d-event"></i>事项</span>
        <span><i class="dot d-outing"></i>外出</span>
        <span><i class="dot d-meeting"></i>会议</span>
        <span><i class="dot d-booking"></i>预约</span>
        <span><i class="dot d-task"></i>任务截止</span>
      </div>
    </div>

    <!-- 月历：点日期进入单日 -->
    <div v-else-if="view === 'month'" class="page-card" v-loading="monthLoading">
      <div class="month-grid">
        <div v-for="w in DOW" :key="w" class="month-dow">{{ w }}</div>
        <div
          v-for="c in monthCells"
          :key="c.key"
          class="month-cell"
          :class="{ out: !c.inMonth, today: c.key === today, has: c.day?.total }"
          @click="c.inMonth && goDay(c.key)"
        >
          <div class="month-date">{{ Number(c.key.slice(8)) }}</div>
          <template v-if="c.day">
            <div v-for="it in visibleMonthItems(c.day)" :key="it.type + it.refId" class="month-chip" :class="'mc-' + monthItemCls(it)">
              <span v-if="it.time" class="mc-time">{{ it.time }}</span>
              <span class="mc-title">{{ it.title }}</span>
            </div>
            <div v-if="visibleMonthItems(c.day).length < (c.day.items?.length || 0)" class="month-more">
              还有 {{ (c.day.items?.length || 0) - visibleMonthItems(c.day).length }} 项
            </div>
          </template>
        </div>
      </div>
    </div>

    <!-- 单日时间轴列表 -->
    <div v-else class="page-card" v-loading="loading">
      <div class="day-axis">
        <div v-if="!dayItems.length" class="tl-empty muted">这天还没有事项，点右上角「添加事项」。</div>
        <div v-for="it in dayItems" :key="it.key" class="day-row">
          <div class="day-rail">
            <i class="day-dot" :class="'d-' + it.cls"></i>
            <span class="day-line" />
          </div>
          <button type="button" class="tl-item day-card" :class="'ti-' + it.cls" @click="onItemClick(it, dateStr)">
            <span class="tl-time">{{ it.time || '全天' }}</span>
            <span class="tl-title">{{ it.title }}</span>
            <span v-if="it.statusCn" class="tl-status">{{ it.statusCn }}</span>
            <span v-if="it.note" class="tl-note muted">{{ it.note }}</span>
          </button>
        </div>
      </div>
    </div>

    <el-dialog v-model="dlg" :title="editId ? '编辑事项' : '添加事项'" width="min(92vw, 420px)" destroy-on-close>
      <el-form label-width="72px">
        <el-form-item label="日期">
          <el-date-picker v-model="form.date" type="date" value-format="YYYY-MM-DD" :clearable="false" style="width: 100%" />
        </el-form-item>
        <el-form-item label="类型">
          <el-radio-group v-model="form.kind" :disabled="!!editId">
            <el-radio-button value="EVENT">事项</el-radio-button>
            <el-radio-button value="OUTING">外出</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="事项">
          <el-input v-model="form.title" :placeholder="form.kind === 'EVENT' ? '如：写周报 / 对接客户（至少 2 字）' : '可留空'" maxlength="80" />
        </el-form-item>
        <el-form-item label="时间">
          <div class="form-time">
            <el-time-select v-model="form.start" start="07:00" step="00:15" end="22:00" placeholder="开始" />
            <span>–</span>
            <el-time-select v-model="form.end" start="07:15" step="00:15" end="22:30" placeholder="结束" />
          </div>
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="form.note" type="textarea" :rows="2" maxlength="300" placeholder="可选" />
        </el-form-item>
        <div v-if="formWarn" class="form-warn">{{ formWarn }}</div>
      </el-form>
      <template #footer>
        <el-button v-if="editId" text type="danger" @click="removeEvent">删除</el-button>
        <span style="flex:1"></span>
        <el-button @click="dlg = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">{{ editId ? '保存' : '添加' }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import dayjs from 'dayjs';
import { agentApi } from '../api';

const router = useRouter();
const today = dayjs().format('YYYY-MM-DD');
const view = ref<'week' | 'month' | 'day'>('week');
const dateStr = ref(today);
const monthStr = ref(dayjs().format('YYYY-MM'));
const DOW = ['一', '二', '三', '四', '五', '六', '日'];

const weekDays = ref<any[]>([]);
const weekLoading = ref(false);
const monthData = ref<any>(null);
const monthLoading = ref(false);
const tl = ref<any>(null);
const loading = ref(false);

const dlg = ref(false);
const saving = ref(false);
const editId = ref('');
const formWarn = ref('');
const form = ref({ date: today, kind: 'EVENT', title: '', note: '', start: '10:00', end: '11:00' });

const STATUS_CN: Record<string, string> = { PENDING: '待确认', CONFIRMED: '已确认', CANCELLED: '已取消' };

function mondayOf(d: string) {
  const x = dayjs(d);
  return x.subtract((x.day() + 6) % 7, 'day').format('YYYY-MM-DD');
}
const weekStart = computed(() => mondayOf(dateStr.value));
const weekLabel = computed(() => {
  const a = dayjs(weekStart.value);
  const b = a.add(6, 'day');
  return `${a.format('M/D')} – ${b.format('M/D')}`;
});
const weekIsCurrent = computed(() => weekStart.value === mondayOf(today));

type TlItem = {
  key: string;
  cls: string;
  time: string;
  title: string;
  note?: string;
  statusCn?: string;
  editable: boolean;
  raw: any;
};

function itemCls(x: any): string {
  if (x.type === 'EVENT') {
    if (x.kind === 'OUTING' || x.kind === 'BUSY') return 'outing';
    if (x.kind === 'FREE') return 'skip'; // 开放可约不再展示
    return 'event';
  }
  if (x.type === 'MEETING') return 'meeting';
  if (x.type === 'BOOKING') return 'booking';
  if (x.type === 'TASK') return 'task';
  return 'event';
}

function normalizeItems(list: any[]): TlItem[] {
  return (list || [])
    .map((x: any) => {
      const cls = itemCls(x);
      if (cls === 'skip') return null;
      return {
        key: `${x.type}-${x.refId ?? x.startMin ?? x.title}`,
        cls,
        time: x.time || '',
        title: x.label || x.title || '事项',
        note: x.note || '',
        statusCn: x.statusCn || (x.status ? STATUS_CN[x.status] : ''),
        editable: x.type === 'EVENT' && (x.kind === 'EVENT' || x.kind === 'OUTING' || !x.kind),
        raw: x,
      } as TlItem;
    })
    .filter(Boolean)
    .sort((a: any, b: any) => String(a.time).localeCompare(String(b.time))) as TlItem[];
}

const weekCols = computed(() => {
  const byDate = new Map<string, any>();
  for (const d of weekDays.value) byDate.set(d.date, d);
  const cols = [];
  for (let i = 0; i < 7; i++) {
    const date = dayjs(weekStart.value).add(i, 'day').format('YYYY-MM-DD');
    const src = byDate.get(date);
    const items = normalizeItems(src?.items || []);
    cols.push({
      date,
      weekday: src?.weekday || ['周一', '周二', '周三', '周四', '周五', '周六', '周日'][i],
      items,
    });
  }
  return cols;
});

const dayItems = computed(() => normalizeItems(tl.value?.items || []));

const monthDayMap = computed(() => {
  const m = new Map<string, any>();
  for (const d of monthData.value?.days ?? []) m.set(d.date, d);
  return m;
});
const monthCells = computed(() => {
  const first = dayjs(monthStr.value + '-01');
  const start = first.subtract((first.day() + 6) % 7, 'day');
  const cells: { key: string; inMonth: boolean; day?: any }[] = [];
  for (let i = 0; i < 42; i++) {
    const d = start.add(i, 'day');
    const key = d.format('YYYY-MM-DD');
    cells.push({ key, inMonth: d.format('YYYY-MM') === monthStr.value, day: monthDayMap.value.get(key) });
  }
  return cells;
});

function monthItemCls(it: any) {
  return itemCls(it) === 'skip' ? 'event' : itemCls(it);
}
function visibleMonthItems(day: any) {
  return (day?.items || []).filter((x: any) => itemCls(x) !== 'skip').slice(0, 3);
}

async function loadWeek() {
  weekLoading.value = true;
  try {
    weekDays.value = (await agentApi.week(weekStart.value)).days || [];
  } catch {
    weekDays.value = [];
  } finally {
    weekLoading.value = false;
  }
}
async function loadMonth() {
  monthLoading.value = true;
  try {
    monthData.value = await agentApi.monthSchedule(monthStr.value);
  } catch {
    monthData.value = null;
  } finally {
    monthLoading.value = false;
  }
}
async function loadDay() {
  loading.value = true;
  try {
    tl.value = await agentApi.timeline(dateStr.value);
  } catch (e: any) {
    ElMessage.error(e?.message || '日程加载失败');
  } finally {
    loading.value = false;
  }
}

function onViewChange(v: any) {
  if (v === 'week') loadWeek();
  else if (v === 'month') loadMonth();
  else loadDay();
}
function shiftWeek(n: number) {
  dateStr.value = dayjs(weekStart.value).add(n * 7, 'day').format('YYYY-MM-DD');
  loadWeek();
}
function goThisWeek() {
  dateStr.value = today;
  loadWeek();
}
function shiftMonth(n: number) {
  monthStr.value = dayjs(monthStr.value + '-01').add(n, 'month').format('YYYY-MM');
  loadMonth();
}
function goThisMonth() {
  monthStr.value = dayjs().format('YYYY-MM');
  loadMonth();
}
function shiftDay(n: number) {
  dateStr.value = dayjs(dateStr.value).add(n, 'day').format('YYYY-MM-DD');
  loadDay();
}
function goToday() {
  dateStr.value = today;
  loadDay();
}
function goDay(key: string) {
  dateStr.value = key;
  view.value = 'day';
  loadDay();
}

function openAdd(date?: string) {
  editId.value = '';
  formWarn.value = '';
  const d = date || (view.value === 'day' ? dateStr.value : today);
  form.value = { date: d, kind: 'EVENT', title: '', note: '', start: '10:00', end: '11:00' };
  dlg.value = true;
}

function onItemClick(it: TlItem, date: string) {
  if (it.raw?.type === 'MEETING' && it.raw?.refId) {
    router.push(`/meetings/${it.raw.refId}`);
    return;
  }
  if (!it.editable) {
    ElMessage.info(it.title);
    return;
  }
  editId.value = String(it.raw.refId || '');
  formWarn.value = '';
  const span = /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(String(it.time || ''));
  form.value = {
    date,
    kind: it.raw.kind === 'OUTING' ? 'OUTING' : 'EVENT',
    title: it.raw.title === '日程安排' ? '' : it.raw.title || '',
    note: it.raw.note || '',
    start: span?.[1] || '10:00',
    end: span?.[2] || '11:00',
  };
  dlg.value = true;
}

function parseMin(hhmm: string) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

async function save() {
  const startMin = parseMin(form.value.start);
  const endMin = parseMin(form.value.end);
  if (startMin == null || endMin == null || endMin <= startMin) {
    formWarn.value = '请填写正确的起止时间';
    return;
  }
  const title = form.value.title.trim();
  if (form.value.kind === 'EVENT' && title.length < 2) {
    formWarn.value = '事项至少 2 个字';
    return;
  }
  saving.value = true;
  try {
    const payload = {
      date: form.value.date,
      startMin,
      endMin,
      kind: form.value.kind,
      title: title || (form.value.kind === 'OUTING' ? '外出' : '事项'),
      note: form.value.note.trim() || undefined,
    };
    if (editId.value) await agentApi.updateEvent(editId.value, payload);
    else await agentApi.createEvent(payload);
    ElMessage.success(editId.value ? '已保存' : '已添加');
    dlg.value = false;
    await refreshAll();
  } catch (e: any) {
    formWarn.value = e?.response?.data?.message || e?.message || '保存失败';
  } finally {
    saving.value = false;
  }
}

async function removeEvent() {
  if (!editId.value) return;
  try {
    await ElMessageBox.confirm('删除这条事项？', '确认删除', { type: 'warning' });
  } catch {
    return;
  }
  try {
    await agentApi.deleteEvent(editId.value);
    ElMessage.success('已删除');
    dlg.value = false;
    await refreshAll();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '删除失败');
  }
}

async function refreshAll() {
  if (view.value === 'week') await loadWeek();
  else if (view.value === 'month') await loadMonth();
  else await loadDay();
  // 同步其它视图缓存
  if (view.value !== 'week') loadWeek();
}

async function refreshQuiet() {
  if (document.visibilityState !== 'visible') return;
  try {
    if (view.value === 'week') weekDays.value = (await agentApi.week(weekStart.value)).days || [];
    else if (view.value === 'day') tl.value = await agentApi.timeline(dateStr.value);
    else monthData.value = await agentApi.monthSchedule(monthStr.value);
  } catch {
    /* ignore */
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
function onVis() {
  if (document.visibilityState === 'visible') refreshQuiet();
}

onMounted(async () => {
  await loadWeek();
  timer = setInterval(refreshQuiet, 60_000);
  document.addEventListener('visibilitychange', onVis);
});
onUnmounted(() => {
  if (timer) clearInterval(timer);
  document.removeEventListener('visibilitychange', onVis);
});
</script>

<style scoped>
.sched-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.sched-nav {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sched-label {
  min-width: 88px;
  text-align: center;
}
.sched-tip {
  margin: -2px 0 12px;
  font-size: 13px;
}
.tl-scroll {
  display: flex;
  gap: 10px;
  overflow-x: auto;
  padding-bottom: 6px;
  scroll-snap-type: x proximity;
}
.tl-day {
  flex: 0 0 220px;
  scroll-snap-align: start;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  background: #fff;
  min-height: 360px;
  display: flex;
  flex-direction: column;
}
.tl-day.today {
  border-color: var(--el-color-success);
  box-shadow: 0 0 0 1px var(--el-color-success-light-7);
}
.tl-day-hd {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--el-border-color-extra-light);
  cursor: pointer;
}
.tl-day-hd b {
  margin-right: 6px;
  font-size: 18px;
}
.tl-list {
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1;
}
.tl-empty {
  font-size: 13px;
  padding: 8px 4px;
}
.tl-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  text-align: left;
  border: 0;
  border-radius: 8px;
  padding: 8px 10px;
  cursor: pointer;
  background: #f5f7fa;
  border-left: 3px solid #909399;
}
.ti-event { background: #ecf5ff; border-left-color: #409eff; }
.ti-outing { background: #fdf6ec; border-left-color: #e6a23c; }
.ti-meeting { background: #f0f9eb; border-left-color: #67c23a; }
.ti-booking { background: #f0f9eb; border-left-color: #95d475; }
.ti-task { background: #f4f4f5; border-left-color: #909399; }
.tl-time { font-size: 12px; color: #606266; }
.tl-title { font-size: 13px; font-weight: 600; color: #303133; line-height: 1.35; }
.tl-status { font-size: 11px; color: #e6a23c; }
.tl-note { font-size: 12px; line-height: 1.3; }
.tl-add { align-self: flex-start; margin-top: 4px; }
.sched-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 10px;
  font-size: 12px;
  color: #606266;
}
.dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2px;
  margin-right: 4px;
  vertical-align: middle;
}
.d-event { background: #409eff; }
.d-outing { background: #e6a23c; }
.d-meeting { background: #67c23a; }
.d-booking { background: #95d475; }
.d-task { background: #909399; }

.month-grid {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 4px;
}
.month-dow {
  text-align: center;
  font-size: 12px;
  color: #909399;
  padding: 4px 0;
}
.month-cell {
  min-height: 84px;
  border-radius: 8px;
  padding: 6px;
  background: #fafafa;
  cursor: pointer;
}
.month-cell.out { opacity: 0.35; cursor: default; }
.month-cell.today { outline: 1px solid var(--el-color-success); background: #f0f9eb; }
.month-cell.has { background: #fff; border: 1px solid var(--el-border-color-lighter); }
.month-date { font-weight: 600; margin-bottom: 4px; }
.month-chip {
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-bottom: 2px;
  padding: 1px 4px;
  border-radius: 3px;
}
.mc-event { background: #ecf5ff; color: #409eff; }
.mc-outing { background: #fdf6ec; color: #e6a23c; }
.mc-meeting, .mc-booking { background: #f0f9eb; color: #67c23a; }
.mc-task { background: #f4f4f5; color: #909399; }
.mc-time { margin-right: 4px; opacity: 0.8; }
.month-more { font-size: 11px; color: #909399; }

.day-axis { display: flex; flex-direction: column; gap: 0; }
.day-row { display: flex; gap: 10px; }
.day-rail {
  width: 14px;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.day-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  margin-top: 12px;
  flex: 0 0 auto;
}
.day-line {
  flex: 1;
  width: 2px;
  background: #ebeef5;
  margin: 4px 0 0;
}
.day-row:last-child .day-line { display: none; }
.day-card { margin-bottom: 10px; }

.form-time {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}
.form-warn {
  color: #f56c6c;
  font-size: 13px;
  margin-left: 72px;
}
.muted { color: #909399; }
</style>
