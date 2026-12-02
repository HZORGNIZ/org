<template>
  <div class="bmp">
    <div class="muted tip">
      从已关联的项目群 / 部门群 / 登记群拉取钉钉听记：元数据在库，摘要与书书发言长文存 MinIO。
      会议有 <b>书书</b> 时额外摘录其发言并打标；机密项目群同样同步；每条必显出处。
    </div>

    <div class="bar">
      <el-input v-model="q" size="small" clearable placeholder="搜标题/出处" style="width: 200px" @keyup.enter="load" />
      <el-checkbox v-model="onlyShushu" @change="load">仅含书书发言</el-checkbox>
      <el-button size="small" :loading="loading" @click="load">刷新</el-button>
      <el-button type="primary" size="small" :loading="syncing" @click="runSync">同步近 {{ days }} 天</el-button>
      <el-input-number v-model="days" size="small" :min="3" :max="420" />
      <el-button
        type="success"
        size="small"
        :disabled="!selectedIds.length"
        :loading="briefLoading"
        @click="runBrief"
      >
        AI 速览（{{ selectedIds.length || '选中' }}）
      </el-button>
    </div>

    <div v-if="summary" class="stats">
      <div class="stat"><b>{{ summary.total }}</b><span>已收录</span></div>
      <div class="stat shushu"><b>{{ summary.shushuCount }}</b><span>含书书发言</span></div>
    </div>

    <el-table
      v-loading="loading"
      :data="rows"
      size="small"
      empty-text="暂无纪要，点「同步」从钉钉拉取"
      @selection-change="onSel"
    >
      <el-table-column type="selection" width="42" />
      <el-table-column label="会议" min-width="200">
        <template #default="{ row }">
          <div class="title-row">
            <a class="link" @click="openDetail(row)">{{ row.title }}</a>
            <el-tag v-if="row.hasShushu" size="small" type="danger" effect="dark">书书发言</el-tag>
          </div>
          <div class="muted tiny">{{ fmtTime(row.startAt) }}</div>
        </template>
      </el-table-column>
      <el-table-column label="出处" min-width="180">
        <template #default="{ row }">
          <span>{{ row.sourceLabel || '—' }}</span>
          <el-tag v-if="row.matchConfidence === 'unmatched'" size="small" type="info" effect="plain">待认领</el-tag>
          <el-tag v-else-if="row.matchConfidence === 'suspected'" size="small" type="warning" effect="plain">疑似</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="行动项" width="80" align="center">
        <template #default="{ row }">{{ row.actionCount || 0 }}</template>
      </el-table-column>
      <el-table-column label="" width="150" fixed="right">
        <template #default="{ row }">
          <el-button text type="primary" size="small" @click="openDetail(row)">详情</el-button>
          <el-button text type="success" size="small" :loading="briefLoading" @click="runBriefOne(row)">速览</el-button>
        </template>
      </el-table-column>
    </el-table>

    <!-- 详情 -->
    <el-drawer v-model="detailVisible" size="min(92vw, 720px)" :title="detail?.title || '会议纪要'">
      <div v-if="detail" class="detail">
        <div class="meta">
          <el-tag v-if="detail.hasShushu" type="danger" effect="dark">含书书发言</el-tag>
          <span class="muted">{{ detail.sourceLabel }}</span>
          <span class="muted">{{ fmtTime(detail.startAt) }}</span>
          <a v-if="detail.url" :href="detail.url" target="_blank" rel="noopener">打开钉钉听记</a>
        </div>
        <div v-if="detail.hasShushu && detail.shushuQuotes?.length" class="sec shushu-box">
          <div class="sec-hd">书书发言摘录（{{ detail.shushuQuotes.length }}）</div>
          <div v-for="(q, i) in detail.shushuQuotes" :key="i" class="quote">
            <b>{{ q.nickName }}</b>
            <p>{{ q.text }}</p>
          </div>
        </div>
        <div class="sec">
          <div class="sec-hd">行动项</div>
          <ul v-if="detail.actionItems?.length">
            <li v-for="(a, i) in detail.actionItems" :key="i">{{ a }}</li>
          </ul>
          <div v-else class="muted">无</div>
        </div>
        <div v-if="detail.aiBrief" class="sec">
          <div class="sec-hd">AI 速览</div>
          <pre class="brief">{{ detail.aiBrief }}</pre>
        </div>
        <div class="sec">
          <div class="sec-hd">摘要</div>
          <pre class="summary">{{ detail.summary || '—' }}</pre>
        </div>
      </div>
    </el-drawer>

    <!-- 批量速览结果 -->
    <el-dialog v-model="briefVisible" title="AI 速览" width="min(92vw, 640px)">
      <pre class="brief">{{ briefText }}</pre>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { bossMinutesApi } from '../api';

const loading = ref(false);
const syncing = ref(false);
const briefLoading = ref(false);
const rows = ref<any[]>([]);
const summary = reactive({ total: 0, shushuCount: 0 });
const q = ref('');
const onlyShushu = ref(false);
const days = ref(14);
const selectedIds = ref<string[]>([]);

const detailVisible = ref(false);
const detail = ref<any>(null);
const briefVisible = ref(false);
const briefText = ref('');

function onSel(list: any[]) {
  selectedIds.value = list.map((r) => r.id);
}

function fmtTime(v?: string) {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function load() {
  loading.value = true;
  try {
    const data = await bossMinutesApi.list({
      q: q.value || undefined,
      hasShushu: onlyShushu.value ? '1' : undefined,
    });
    rows.value = data.rows || [];
    summary.total = data.total || 0;
    summary.shushuCount = data.shushuCount || 0;
  } catch {
    rows.value = [];
  } finally {
    loading.value = false;
  }
}

async function runSync() {
  syncing.value = true;
  try {
    const r = await bossMinutesApi.sync({ days: days.value });
    ElMessage.success(
      `同步完成：扫描 ${r.listed}，入库 ${r.upserted}，含书书 ${r.withShushu}` +
        (r.errors ? `，失败 ${r.errors}` : ''),
    );
    await load();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || e?.message || '同步失败');
  } finally {
    syncing.value = false;
  }
}

async function openDetail(row: any) {
  try {
    detail.value = await bossMinutesApi.detail(row.id);
    detailVisible.value = true;
  } catch {
    ElMessage.error('加载详情失败');
  }
}

async function runBrief() {
  if (!selectedIds.value.length) return;
  briefLoading.value = true;
  try {
    const r = await bossMinutesApi.aiBrief({ ids: selectedIds.value });
    briefText.value = r.brief || '';
    briefVisible.value = true;
  } finally {
    briefLoading.value = false;
  }
}

async function runBriefOne(row: any) {
  briefLoading.value = true;
  try {
    const r = await bossMinutesApi.aiBrief({ ids: [row.id] });
    briefText.value = r.brief || '';
    briefVisible.value = true;
    if (detail.value?.id === row.id) {
      detail.value = { ...detail.value, aiBrief: r.brief };
    }
  } finally {
    briefLoading.value = false;
  }
}

onMounted(load);
</script>

<style scoped>
.tip { font-size: 12px; line-height: 1.5; margin-bottom: 10px; }
.bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
.stats { display: flex; gap: 8px; margin-bottom: 12px; }
.stat { padding: 8px 12px; border-radius: 8px; background: #f5f7fa; display: flex; flex-direction: column; min-width: 88px; }
.stat b { font-size: 18px; }
.stat span { font-size: 12px; color: var(--el-text-color-secondary); }
.stat.shushu { background: #fff1f0; }
.title-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.link { cursor: pointer; font-weight: 600; color: inherit; }
.link:hover { color: var(--el-color-primary); }
.tiny { font-size: 11px; }
.muted { color: var(--el-text-color-secondary); }
.detail { display: flex; flex-direction: column; gap: 14px; padding: 0 8px 24px; }
.meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.sec-hd { font-weight: 600; margin-bottom: 8px; }
.shushu-box { background: #fff1f0; border-radius: 10px; padding: 10px 12px; }
.quote { margin-bottom: 8px; }
.quote p { margin: 4px 0 0; white-space: pre-wrap; line-height: 1.5; font-size: 13px; }
.summary, .brief {
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.55;
  margin: 0;
  max-height: 60vh;
  overflow: auto;
}
</style>
