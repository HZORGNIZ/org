<template>
  <div class="insight-card">
    <div class="insight-hd">
      <div class="insight-left">
        <span class="insight-badge">AI 总结</span>
        <span class="insight-title">今日个人情况</span>
        <span v-if="metaText" class="insight-meta">{{ metaText }}</span>
      </div>
      <button type="button" class="insight-refresh" :disabled="loading" @click="reload(true)">
        {{ loading ? '生成中…' : '刷新' }}
      </button>
    </div>

    <div v-if="error && !summary" class="insight-empty muted">{{ error }}</div>
    <template v-else>
      <div class="insight-block">
        <div class="insight-label">总结</div>
        <p class="insight-text">{{ summary || (loading ? '正在根据最新数据生成…' : '暂无总结') }}</p>
      </div>
      <div class="insight-block">
        <div class="insight-label">点评</div>
        <p class="insight-text">{{ commentary || (loading ? '…' : '暂无点评') }}</p>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { reportsApi } from '../api';

const loading = ref(false);
const summary = ref('');
const commentary = ref('');
const date = ref('');
const generatedAt = ref<string | null>(null);
const error = ref('');

const metaText = computed(() => {
  if (generatedAt.value) {
    const t = new Date(generatedAt.value);
    if (!Number.isNaN(t.getTime())) {
      const hh = String(t.getHours()).padStart(2, '0');
      const mm = String(t.getMinutes()).padStart(2, '0');
      return `${date.value || ''} · ${hh}:${mm} 更新`;
    }
  }
  return date.value || '';
});

async function reload(force = false) {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const res = force
      ? await reportsApi.refreshPersonalInsight()
      : await reportsApi.personalInsight();
    summary.value = String(res?.summary || '').trim();
    commentary.value = String(res?.commentary || '').trim();
    date.value = res?.date || '';
    generatedAt.value = res?.generatedAt || null;
    if (!summary.value && !commentary.value) {
      error.value = res?.reason || '暂时无法生成总结，请稍后刷新';
    } else if (force) {
      ElMessage.success('已按最新数据更新');
    }
  } catch (e: any) {
    error.value = e?.message || '加载失败，请稍后刷新';
    if (force) ElMessage.error(error.value);
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  reload(false);
});
</script>

<style scoped>
.insight-card {
  margin-bottom: 12px;
  padding: 14px 16px 16px;
  background: #fff;
  border: 1px solid #dbe7fb;
  border-radius: 14px;
  box-shadow: 0 8px 20px rgba(18, 62, 134, 0.06);
}
.insight-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}
.insight-left {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
}
.insight-badge {
  flex: none;
  font-size: 12px;
  font-weight: 600;
  color: #fff;
  background: var(--app-brand, #428bff);
  border-radius: 6px;
  padding: 2px 8px;
}
.insight-title {
  font-size: 15px;
  font-weight: 600;
  color: #17335f;
}
.insight-meta {
  font-size: 12px;
  color: #7a8699;
}
.insight-refresh {
  flex: none;
  height: 28px;
  padding: 0 12px;
  border: 1px solid #dbe7fb;
  border-radius: 999px;
  background: #f2f7ff;
  color: #1b4fa8;
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s;
}
.insight-refresh:hover:not(:disabled) {
  border-color: var(--app-brand, #428bff);
  color: var(--app-brand, #428bff);
}
.insight-refresh:disabled {
  opacity: 0.65;
  cursor: default;
}
.insight-block + .insight-block {
  margin-top: 10px;
}
.insight-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--app-brand, #428bff);
  margin-bottom: 4px;
}
.insight-text {
  margin: 0;
  font-size: 14px;
  line-height: 1.75;
  color: #1f2d3d;
  white-space: pre-wrap;
  word-break: break-word;
}
.insight-empty {
  padding: 6px 0;
  font-size: 13px;
}
</style>
