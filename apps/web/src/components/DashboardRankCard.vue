<template>
  <div class="page-card rank-card">
    <div class="rk-hd">
      <div class="rk-title">{{ title }}</div>
      <span v-if="subtitle" class="muted rk-sub">{{ subtitle }}</span>
    </div>
    <div v-if="!rows.length" class="muted empty">{{ emptyText || '暂无数据' }}</div>
    <template v-else>
      <RankRows :rows="shown" />
      <button v-if="rows.length > topN" type="button" class="rank-more" @click="openFull">
        查看全部（共 {{ rows.length }}）
      </button>
    </template>

    <el-dialog v-model="dialog" :title="`${title} · 全部`" width="min(92vw, 520px)" append-to-body>
      <RankRows :rows="rows" />
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import RankRows from './RankRows.vue';
import type { RankRow } from './rank-row';

const props = withDefaults(
  defineProps<{
    title: string;
    subtitle?: string;
    rows: RankRow[];
    emptyText?: string;
    topN?: number;
  }>(),
  { subtitle: '', emptyText: '', topN: 10 },
);

const dialog = ref(false);
const shown = computed(() => props.rows.slice(0, props.topN));
function openFull() {
  dialog.value = true;
}
</script>

<style scoped>
.rank-card {
  height: 100%;
  display: flex;
  flex-direction: column;
}
.rk-hd {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}
.rk-title {
  font-weight: 600;
  font-size: 15px;
}
.rk-sub {
  font-size: 12px;
}
.empty {
  padding: 12px 0;
  font-size: 13px;
}
.rank-more {
  width: 100%;
  margin-top: 8px;
  padding: 6px 0;
  border: 1px dashed var(--el-border-color);
  border-radius: 6px;
  background: #fff;
  color: var(--el-text-color-secondary);
  font-size: 13px;
  cursor: pointer;
}
.rank-more:hover {
  color: var(--el-color-primary);
  border-color: var(--el-color-primary-light-5);
}
</style>
