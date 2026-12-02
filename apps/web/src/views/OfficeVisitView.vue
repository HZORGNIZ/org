<template>
  <div class="page">
    <div class="page-head">
      <div>
        <div class="page-title">到岗预约</div>
        <div class="muted tip">
          <template v-if="activeTab === 'week'">
            <template v-if="data?.canManage">
              你可填写「开放可来」时段；全员都能在开放窗内点「登记到岗」。同一时段可多人。
            </template>
            <template v-else>
              全员可用：在下方已开放的时段点「登记到岗」即可预约来公司时间；开放时段由管理员/部门负责人填写。
            </template>
          </template>
          <template v-else>
            查看今天之前的开放时段与到岗登记（含已取消）。默认显示近 30 天。
          </template>
        </div>
      </div>
      <div class="head-actions">
        <el-button v-if="activeTab === 'week' && data?.canManage" type="primary" @click="openCreateOpen()">
          开放可来时段
        </el-button>
        <el-button :loading="loading" @click="reload">刷新</el-button>
      </div>
    </div>

    <el-tabs v-model="activeTab" class="ov-tabs" @tab-change="onTabChange">
      <el-tab-pane label="近期预约" name="week">
        <div v-if="data" class="summary">
          <el-tag size="small" type="success" effect="plain">全员可预约</el-tag>
          <span>开放 {{ data.summary?.openCount ?? 0 }} 段</span>
          <span>已登记 {{ data.summary?.visitCount ?? 0 }} 人次</span>
          <span>我的 {{ data.summary?.myVisitCount ?? 0 }} 段</span>
          <span class="muted">{{ data.from }} ~ {{ data.to }}</span>
        </div>

        <div v-if="data && !data.summary?.openCount" class="empty-banner">
          <template v-if="data.canManage">近 7 天还没有开放时段，点右上角「开放可来时段」后，同事就能来预约。</template>
          <template v-else>近 7 天暂未开放可来时段，请稍后再看，或提醒管理员/部门负责人先放出时间。</template>
        </div>

        <div v-loading="loading" class="days">
          <div v-for="d in data?.days || []" :key="d.date" class="day-card" :class="{ today: d.date === data?.today }">
            <div class="day-head">
              <div class="day-title">
                <b>{{ d.label }}</b>
                <el-tag v-if="d.date === data?.today" size="small" type="success" effect="plain">今天</el-tag>
              </div>
              <div class="muted">到岗 {{ d.visitCount }} 人</div>
            </div>

            <div class="sec">
              <div class="sec-title">可来时段</div>
              <div v-if="!d.opens?.length" class="empty">本日暂未开放（有开放后即可预约）</div>
              <div v-else class="chips">
                <div v-for="o in d.opens" :key="o.id" class="chip open">
                  <div class="chip-main">
                    <b>{{ o.range }}</b>
                    <span v-if="o.note" class="muted">{{ o.note }}</span>
                  </div>
                  <div class="chip-acts">
                    <el-button size="small" type="primary" @click="openCreateVisit(d, o)">我要预约</el-button>
                    <el-button v-if="data?.canManage" size="small" text type="danger" @click="removeOpen(o)">删除</el-button>
                  </div>
                </div>
              </div>
            </div>

            <div class="sec">
              <div class="sec-title">到岗名单</div>
              <div v-if="!d.visits?.length" class="empty">暂无登记</div>
              <div v-else class="chips">
                <div v-for="v in d.visits" :key="v.id" class="chip visit" :class="{ mine: v.mine }">
                  <div class="chip-main">
                    <b>{{ v.userName }}</b>
                    <span>{{ v.range }}</span>
                    <span v-if="v.departmentName" class="muted">{{ v.departmentName }}</span>
                    <span v-if="v.note" class="muted">{{ v.note }}</span>
                  </div>
                  <el-button v-if="v.mine || data?.canManage" size="small" text type="danger" @click="cancelVisit(v)">
                    取消
                  </el-button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane label="历史记录" name="history">
        <div class="history-bar">
          <span class="muted">回溯</span>
          <el-radio-group v-model="historyDays" size="small" @change="loadHistory">
            <el-radio-button :value="14">14 天</el-radio-button>
            <el-radio-button :value="30">30 天</el-radio-button>
            <el-radio-button :value="60">60 天</el-radio-button>
            <el-radio-button :value="90">90 天</el-radio-button>
          </el-radio-group>
        </div>

        <div v-if="history" class="summary">
          <span>开放 {{ history.summary?.openCount ?? 0 }} 段</span>
          <span>已登记 {{ history.summary?.visitCount ?? 0 }} 人次</span>
          <span v-if="history.summary?.cancelledCount">已取消 {{ history.summary.cancelledCount }}</span>
          <span>我的 {{ history.summary?.myVisitCount ?? 0 }} 段</span>
          <span class="muted">{{ history.from }} ~ {{ history.to }}</span>
        </div>

        <div v-if="history && !(history.days || []).length" class="empty-banner info">
          所选范围内暂无历史开放时段或到岗登记。
        </div>

        <div v-loading="historyLoading" class="days">
          <div v-for="d in history?.days || []" :key="'h-' + d.date" class="day-card past">
            <div class="day-head">
              <div class="day-title">
                <b>{{ d.label }}</b>
              </div>
              <div class="muted">到岗 {{ d.visitCount }} 人</div>
            </div>

            <div class="sec">
              <div class="sec-title">当时开放时段</div>
              <div v-if="!d.opens?.length" class="empty">无开放记录</div>
              <div v-else class="chips">
                <div v-for="o in d.opens" :key="o.id" class="chip open">
                  <div class="chip-main">
                    <b>{{ o.range }}</b>
                    <span v-if="o.note" class="muted">{{ o.note }}</span>
                    <span v-if="o.createdByName" class="muted">开放人 {{ o.createdByName }}</span>
                  </div>
                </div>
              </div>
            </div>

            <div class="sec">
              <div class="sec-title">到岗记录</div>
              <div v-if="!d.visits?.length" class="empty">无登记</div>
              <div v-else class="chips">
                <div
                  v-for="v in d.visits"
                  :key="v.id"
                  class="chip visit"
                  :class="{ mine: v.mine, cancelled: v.status === 'CANCELLED' }"
                >
                  <div class="chip-main">
                    <b>{{ v.userName }}</b>
                    <span>{{ v.range }}</span>
                    <el-tag v-if="v.status === 'CANCELLED'" size="small" type="info" effect="plain">已取消</el-tag>
                    <span v-if="v.departmentName" class="muted">{{ v.departmentName }}</span>
                    <span v-if="v.note" class="muted">{{ v.note }}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </el-tab-pane>
    </el-tabs>

    <el-dialog v-model="openDlg" title="开放可来时段" width="min(92vw, 420px)" destroy-on-close>
      <el-form label-position="top">
        <el-form-item label="日期">
          <el-select v-model="openForm.date" class="full">
            <el-option v-for="d in data?.days || []" :key="d.date" :label="d.label" :value="d.date" />
          </el-select>
        </el-form-item>
        <div class="row2">
          <el-form-item label="开始">
            <el-time-select v-model="openForm.start" start="08:00" step="00:30" end="22:00" placeholder="开始" />
          </el-form-item>
          <el-form-item label="结束">
            <el-time-select v-model="openForm.end" start="08:30" step="00:30" end="22:30" placeholder="结束" />
          </el-form-item>
        </div>
        <el-form-item label="备注（可选）">
          <el-input v-model="openForm.note" placeholder="如：上午可来公司" maxlength="200" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="openDlg = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submitOpen">开放</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="visitDlg" title="登记到岗时间" width="min(92vw, 420px)" destroy-on-close>
      <el-form label-position="top">
        <el-form-item label="日期">
          <el-input :model-value="visitForm.label" disabled />
        </el-form-item>
        <el-form-item label="落在开放窗">
          <el-input :model-value="visitForm.openRange" disabled />
        </el-form-item>
        <div class="row2">
          <el-form-item label="我来的开始">
            <el-time-select
              v-model="visitForm.start"
              :start="visitForm.openStart"
              step="00:30"
              :end="visitForm.openEnd"
              placeholder="开始"
            />
          </el-form-item>
          <el-form-item label="结束">
            <el-time-select
              v-model="visitForm.end"
              :start="visitForm.openStart"
              step="00:30"
              :end="visitForm.openEnd"
              placeholder="结束"
            />
          </el-form-item>
        </div>
        <el-form-item label="备注（可选）">
          <el-input v-model="visitForm.note" placeholder="如：下午对项目" maxlength="200" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="visitDlg = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submitVisit">登记</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { officeVisitsApi } from '../api';

const activeTab = ref<'week' | 'history'>('week');
const loading = ref(false);
const historyLoading = ref(false);
const saving = ref(false);
const data = ref<any>(null);
const history = ref<any>(null);
const historyDays = ref(30);
const historyLoaded = ref(false);

const openDlg = ref(false);
const openForm = reactive({ date: '', start: '10:00', end: '12:00', note: '' });

const visitDlg = ref(false);
const visitForm = reactive({
  date: '',
  label: '',
  openSlotId: '',
  openRange: '',
  openStart: '09:00',
  openEnd: '18:00',
  start: '10:00',
  end: '12:00',
  note: '',
});

async function loadWeek() {
  loading.value = true;
  try {
    data.value = await officeVisitsApi.week();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '加载失败');
  } finally {
    loading.value = false;
  }
}

async function loadHistory() {
  historyLoading.value = true;
  try {
    history.value = await officeVisitsApi.history(historyDays.value);
    historyLoaded.value = true;
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '历史加载失败');
  } finally {
    historyLoading.value = false;
  }
}

async function reload() {
  if (activeTab.value === 'history') await loadHistory();
  else await loadWeek();
}

function onTabChange(name: string | number) {
  if (String(name) === 'history' && !historyLoaded.value) loadHistory();
}

function openCreateOpen() {
  openForm.date = data.value?.today || data.value?.days?.[0]?.date || '';
  openForm.start = '10:00';
  openForm.end = '12:00';
  openForm.note = '';
  openDlg.value = true;
}

async function submitOpen() {
  if (!openForm.date || !openForm.start || !openForm.end) return ElMessage.warning('请完整填写时段');
  saving.value = true;
  try {
    await officeVisitsApi.createOpen({
      date: openForm.date,
      startMin: openForm.start,
      endMin: openForm.end,
      note: openForm.note,
    });
    ElMessage.success('已开放');
    openDlg.value = false;
    await loadWeek();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '开放失败');
  } finally {
    saving.value = false;
  }
}

async function removeOpen(o: any) {
  try {
    await ElMessageBox.confirm(`删除开放时段 ${o.range}？已有登记不会自动取消。`, '确认删除', { type: 'warning' });
  } catch {
    return;
  }
  try {
    await officeVisitsApi.deleteOpen(o.id);
    ElMessage.success('已删除');
    await loadWeek();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '删除失败');
  }
}

function openCreateVisit(day: any, open: any) {
  visitForm.date = day.date;
  visitForm.label = day.label;
  visitForm.openSlotId = open.id;
  visitForm.openRange = open.range;
  visitForm.openStart = open.range?.split('-')?.[0] || '09:00';
  visitForm.openEnd = open.range?.split('-')?.[1] || '18:00';
  visitForm.start = visitForm.openStart;
  visitForm.end = visitForm.openEnd;
  visitForm.note = '';
  visitDlg.value = true;
}

async function submitVisit() {
  if (!visitForm.start || !visitForm.end) return ElMessage.warning('请选择到岗时段');
  saving.value = true;
  try {
    await officeVisitsApi.create({
      date: visitForm.date,
      startMin: visitForm.start,
      endMin: visitForm.end,
      note: visitForm.note,
      openSlotId: visitForm.openSlotId,
    });
    ElMessage.success('已登记到岗');
    visitDlg.value = false;
    await loadWeek();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '登记失败');
  } finally {
    saving.value = false;
  }
}

async function cancelVisit(v: any) {
  try {
    await ElMessageBox.confirm(`取消 ${v.userName} 的到岗登记（${v.range}）？`, '确认取消', { type: 'warning' });
  } catch {
    return;
  }
  try {
    await officeVisitsApi.cancel(v.id);
    ElMessage.success('已取消');
    await loadWeek();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || '取消失败');
  }
}

onMounted(loadWeek);
</script>

<style scoped>
.page-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.tip {
  margin-top: 4px;
  font-size: 13px;
  line-height: 1.5;
  max-width: 640px;
}
.empty-banner {
  margin: 8px 0 12px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #fdf6ec;
  color: #b88230;
  font-size: 13px;
  line-height: 1.5;
}
.empty-banner.info {
  background: #f4f4f5;
  color: #909399;
}
.head-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.summary {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin: 4px 0 14px;
  font-size: 13px;
  color: #606266;
}
.history-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.days {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 12px;
}
.day-card {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  padding: 12px;
  background: #fff;
}
.day-card.today {
  border-color: var(--el-color-success);
  box-shadow: 0 0 0 1px var(--el-color-success-light-7);
}
.day-card.past {
  background: #fcfcfd;
}
.day-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
.day-title {
  display: flex;
  align-items: center;
  gap: 6px;
}
.sec {
  margin-top: 8px;
}
.sec-title {
  font-size: 12px;
  color: #909399;
  margin-bottom: 6px;
}
.empty {
  font-size: 13px;
  color: #c0c4cc;
  padding: 4px 0;
}
.chips {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.chip {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: #f5f7fa;
}
.chip.open {
  background: #f0f9eb;
}
.chip.visit.mine {
  background: #ecf5ff;
}
.chip.visit.cancelled {
  opacity: 0.72;
  background: #f4f4f5;
}
.chip-main {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  align-items: baseline;
  font-size: 13px;
  min-width: 0;
}
.chip-acts {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
}
.row2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.full {
  width: 100%;
}
.muted {
  color: #909399;
}
@media (max-width: 767.98px) {
  .page-head {
    flex-direction: column;
    align-items: stretch;
  }
  .head-actions {
    width: 100%;
  }
  .head-actions :deep(.el-button) {
    flex: 1;
  }
  .days {
    grid-template-columns: 1fr;
  }
  .chip {
    flex-direction: column;
    align-items: stretch;
  }
  .chip-acts {
    justify-content: flex-end;
  }
  .row2 {
    grid-template-columns: 1fr;
  }
}
</style>
