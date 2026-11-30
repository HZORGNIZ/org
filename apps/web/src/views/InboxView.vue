<template>
  <div class="page">
    <div class="page-title-row">
      <div class="page-title">
        待办
        <span v-if="total" class="muted title-sub">共 {{ total }} 条待处理</span>
      </div>
      <el-button text type="primary" size="small" @click="$router.push('/reports?tab=pbc&view=review')">PBC 工作台 →</el-button>
    </div>
    <PendingReviewPanel @jump="onJump" />
  </div>
</template>

<script setup lang="ts">
import { useRouter } from 'vue-router';
import PendingReviewPanel from '../components/PendingReviewPanel.vue';
import { usePendingReview } from '../utils/usePendingReview';

const router = useRouter();
const { total, load } = usePendingReview();
load();

/** 与工作台原「待我审核」跳转一致：项目进详情；PBC 进我的工作对应视图 */
function onJump(payload: { kind: 'project' | 'pbc-plan' | 'pbc-review'; id?: string }) {
  if (payload.kind === 'project') {
    if (payload.id) router.push('/projects/' + payload.id);
    return;
  }
  if (payload.kind === 'pbc-plan') {
    router.push({ name: 'reports', query: { tab: 'pbc' } });
    return;
  }
  if (payload.kind === 'pbc-review') {
    router.push({ name: 'reports', query: { tab: 'pbc', view: 'review' } });
  }
}
</script>

<style scoped>
.page-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.title-sub {
  font-size: 13px;
  font-weight: 400;
  margin-left: 10px;
}
</style>
