<template>
  <div class="page-card wtp" v-loading="loading">
    <div class="wtp-head">
      <div class="wtp-tabs">
        <button class="wtp-tt" :class="{ on: sub === 'todo' }" @click="setSub('todo')">
          待我完成 <b>{{ my.todo.length }}</b>
        </button>
        <button
          v-if="reviewTotal > 0 || auth.isAdmin || auth.isDeptLeader"
          class="wtp-tt"
          :class="{ on: sub === 'review' }"
          @click="setSub('review')"
        >
          待我审核 <b :class="{ danger: reviewTotal > 0 }">{{ reviewTotal }}</b>
        </button>
        <button class="wtp-tt" :class="{ on: sub === 'overdue' }" @click="setSub('overdue')">
          已逾期 <b :class="{ danger: overdueRows.length > 0 }">{{ overdueRows.length }}</b>
        </button>
        <button v-if="my.done.length" class="wtp-tt" :class="{ on: sub === 'done' }" @click="setSub('done')">
          近 7 天完成 <b>{{ my.done.length }}</b>
        </button>
      </div>
      <div class="wtp-actions">
        <el-button text type="primary" size="small" :loading="loading" @click="reload">刷新</el-button>
        <el-button text type="primary" size="small" @click="$router.push({ path: '/reports', query: { tab: 'task' } })">
          全部任务 →
        </el-button>
      </div>
    </div>

    <!-- 待我审核：复用既有聚合面板（项目 / PBC 计划 / PBC 考核 / 预约） -->
    <PendingReviewPanel v-if="sub === 'review'" embedded @jump="onJump" />

    <template v-else>
      <div v-if="!rows.length" class="muted wtp-empty">
        {{
          sub === 'todo'
            ? '当前没有待办任务'
            : sub === 'overdue'
              ? '没有已逾期的任务'
              : '近 7 天没有已完成的任务'
        }}
      </div>

      <TaskUpdatePopover v-for="t in rows" :key="t.id" :task="t" @open="openTask(t.id)">
        <div class="wtp-row" @click="openTask(t.id)">
          <el-tag :type="TASK_STATUS[t.status]?.type" size="small">{{ TASK_STATUS[t.status]?.label }}</el-tag>
          <span class="wtp-title ellipsis">{{ t.title }}</span>
          <span class="muted wtp-proj">{{ t.project?.name }}</span>
          <span v-if="t.dueDate" class="due" :class="{ overdue: isOverdue(t.dueDate) }">{{ fmt(t.dueDate, 'MM-DD') }}</span>
          <span v-else-if="sub === 'done' && t.completedAt" class="muted done-at">{{ fmt(t.completedAt, 'MM-DD HH:mm') }} 完成</span>
          <span class="wtp-ops" @click.stop>
            <template v-if="sub !== 'done'">
              <el-button
                v-if="t.status === 'TODO'"
                text
                size="small"
                class="op"
                :loading="busyTask === t.id"
                @click="quickStatus(t, 'IN_PROGRESS')"
              >开始</el-button>
              <el-button
                type="success"
                size="small"
                round
                class="op-done"
                :loading="busyTask === t.id"
                title="直接标记为已完成"
                @click="quickStatus(t, 'DONE')"
              >✓ 完成</el-button>
            </template>
            <el-button
              v-else
              text
              size="small"
              class="op"
              :loading="busyTask === t.id"
              @click="quickStatus(t, 'IN_PROGRESS')"
            >重新打开</el-button>
            <el-dropdown trigger="click" @command="(v: string) => quickDue(t, v)">
              <el-button text type="primary" size="small" class="op" :disabled="busyTask === t.id">
                改期<el-icon :size="10"><ArrowDown /></el-icon>
              </el-button>
              <template #dropdown>
                <el-dropdown-menu>
                  <li class="op-tip">{{ t.dueDate ? `当前截止：${fmt(t.dueDate, 'YYYY-MM-DD HH:mm')}` : '当前没有截止时间' }}</li>
                  <el-dropdown-item v-for="o in DUE_OPTIONS" :key="o.key" :command="o.key">{{ o.label }}</el-dropdown-item>
                  <el-dropdown-item v-if="t.dueDate" divided command="clear">清除截止时间</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </span>
        </div>
      </TaskUpdatePopover>

      <div v-if="sub === 'todo' && my.hidden" class="muted wtp-hidden">
        另有 {{ my.hidden }} 条任务在已放进回收站的项目里，不计入待办（恢复项目后可见）
      </div>
    </template>

    <TaskDetailDrawer v-model="taskDrawer" :task-id="taskId" @changed="reload" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { ArrowDown } from '@element-plus/icons-vue';
import dayjs from 'dayjs';
import { tasksApi } from '../api';
import { useAuthStore } from '../stores/auth';
import { TASK_STATUS, fmt } from '../utils/format';
import { usePendingReview } from '../utils/usePendingReview';
import TaskUpdatePopover from './TaskUpdatePopover.vue';
import TaskDetailDrawer from './TaskDetailDrawer.vue';
import PendingReviewPanel from './PendingReviewPanel.vue';

type SubKey = 'todo' | 'review' | 'overdue' | 'done';

const props = defineProps<{
  /** 外部指定初始子页（如深链 ?sub=review） */
  initialSub?: string;
}>();

const emit = defineEmits<{
  (e: 'jump', payload: { kind: 'project' | 'pbc-plan' | 'pbc-review'; id?: string }): void;
  (e: 'counts', payload: { todo: number; review: number; overdue: number; total: number }): void;
}>();

const auth = useAuthStore();
const route = useRoute();
const router = useRouter();

const loading = ref(false);
const my = ref<{ todo: any[]; done: any[]; overdue: number; hidden: number }>({
  todo: [],
  done: [],
  overdue: 0,
  hidden: 0,
});
const review = usePendingReview();
const reviewTotal = computed(() => review.total.value);

const sub = ref<SubKey>('todo');

function normSub(v: any): SubKey {
  const s = String(v ?? '');
  if (s === 'review' || s === 'overdue' || s === 'done') return s;
  return 'todo';
}

function setSub(next: SubKey) {
  sub.value = next;
  const q = { ...route.query };
  if (next === 'todo') delete q.sub;
  else q.sub = next;
  router.replace({ query: q });
}

const overdueRows = computed(() =>
  my.value.todo.filter((t) => t.dueDate && dayjs(t.dueDate).isBefore(dayjs())),
);

const rows = computed(() => {
  if (sub.value === 'done') return my.value.done;
  if (sub.value === 'overdue') return overdueRows.value;
  return my.value.todo;
});

function isOverdue(d: string) {
  return dayjs(d).isBefore(dayjs(), 'day');
}

const taskDrawer = ref(false);
const taskId = ref('');
function openTask(id: string) {
  taskId.value = id;
  taskDrawer.value = true;
}

const busyTask = ref('');
const DUE_OPTIONS = [
  { key: 'today', label: '今天下班前' },
  { key: 'tomorrow', label: '明天' },
  { key: 'friday', label: '本周五' },
  { key: 'week', label: '一周后' },
];

function dueTarget(t: any, key: string): string | null {
  if (key === 'clear') return null;
  const base = t.dueDate ? dayjs(t.dueDate) : null;
  const today = dayjs();
  const day =
    key === 'tomorrow'
      ? today.add(1, 'day')
      : key === 'friday'
        ? today.add((5 - today.day() + 7) % 7, 'day')
        : key === 'week'
          ? today.add(7, 'day')
          : today;
  const hour = key === 'today' ? 18 : base ? base.hour() : 18;
  return day
    .hour(hour)
    .minute(base && key !== 'today' ? base.minute() : 0)
    .second(0)
    .millisecond(0)
    .toISOString();
}

async function quickStatus(t: any, status: 'DONE' | 'IN_PROGRESS') {
  if (busyTask.value) return;
  busyTask.value = t.id;
  try {
    await tasksApi.update(t.id, { status });
    ElMessage.success(status === 'DONE' ? `已完成「${t.title}」` : `已把「${t.title}」改为进行中`);
    await reload();
  } finally {
    busyTask.value = '';
  }
}

async function quickDue(t: any, key: string) {
  if (busyTask.value) return;
  const dueDate = dueTarget(t, key);
  busyTask.value = t.id;
  try {
    await tasksApi.update(t.id, { dueDate });
    ElMessage.success(
      dueDate ? `「${t.title}」截止已改为 ${fmt(dueDate, 'MM-DD HH:mm')}` : `已清除「${t.title}」的截止时间`,
    );
    await reload();
  } finally {
    busyTask.value = '';
  }
}

function onJump(payload: { kind: 'project' | 'pbc-plan' | 'pbc-review'; id?: string }) {
  emit('jump', payload);
}

function emitCounts() {
  const todo = my.value.todo.length;
  const reviewN = reviewTotal.value;
  const overdue = overdueRows.value.length;
  emit('counts', { todo, review: reviewN, overdue, total: todo + reviewN });
}

async function reload() {
  loading.value = true;
  try {
    const [myData] = await Promise.all([tasksApi.my().catch(() => null), review.load()]);
    if (myData) {
      my.value = {
        todo: Array.isArray(myData.todo) ? myData.todo : [],
        done: Array.isArray(myData.done) ? myData.done : [],
        overdue: Number(myData.overdue) || 0,
        hidden: Number(myData.hidden) || 0,
      };
    }
  } finally {
    loading.value = false;
    emitCounts();
  }
}

watch(
  () => props.initialSub ?? route.query.sub,
  (v) => {
    const next = normSub(v);
    if (next !== sub.value) sub.value = next;
  },
  { immediate: true },
);

onMounted(() => {
  reload();
});

defineExpose({ reload, reviewTotal, todoCount: computed(() => my.value.todo.length) });
</script>

<style scoped>
.wtp {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.wtp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.wtp-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.wtp-tt {
  border: none;
  background: transparent;
  padding: 6px 12px;
  border-radius: 6px;
  font-size: 13px;
  color: #606266;
  cursor: pointer;
}
.wtp-tt b {
  font-weight: 600;
  margin-left: 2px;
}
.wtp-tt b.danger {
  color: #f56c6c;
}
.wtp-tt.on {
  background: #ecf5ff;
  color: #409eff;
  font-weight: 600;
}
.wtp-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}
.wtp-empty {
  padding: 24px 8px;
  font-size: 13px;
}
.wtp-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 6px;
  border-radius: 6px;
  cursor: pointer;
}
.wtp-row:hover {
  background: #f5f8ff;
}
.wtp-row + .wtp-row {
  border-top: 1px solid #f0f2f5;
}
.wtp-title {
  font-size: 14px;
  min-width: 0;
  flex: 1;
}
.wtp-proj {
  font-size: 12px;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.due {
  font-size: 12px;
  color: #909399;
  flex-shrink: 0;
}
.due.overdue {
  color: #f56c6c;
  font-weight: 600;
}
.done-at {
  font-size: 12px;
  flex-shrink: 0;
}
.wtp-ops {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.op-done {
  padding: 4px 10px !important;
}
.op-tip {
  list-style: none;
  padding: 6px 16px;
  font-size: 12px;
  color: #909399;
}
.wtp-hidden {
  font-size: 12px;
  padding: 4px 6px 0;
}
@media (max-width: 767px) {
  .wtp-proj {
    display: none;
  }
}
</style>
