<template>
  <div class="page">
    <div class="page-title">老板AI分身</div>
    <div class="muted tip">
      管理员专属：日程管理 + 会议纪要收录（供后续分身训练与 AI 速览）。
      团队来公司请用
      <router-link to="/office-visits">到岗预约</router-link>。
    </div>

    <el-tabs v-model="tab" class="boss-tabs">
      <el-tab-pane label="我的日程" name="schedule" />
      <el-tab-pane name="minutes">
        <template #label>
          会议纪要收录
          <el-badge v-if="shushuBadge > 0" :value="shushuBadge" :max="99" class="tab-badge" />
        </template>
      </el-tab-pane>
    </el-tabs>

    <MyScheduleTab v-if="tab === 'schedule'" />
    <div v-else class="page-card">
      <BossMinutesPanel />
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import MyScheduleTab from '../components/MyScheduleTab.vue';
import BossMinutesPanel from '../components/BossMinutesPanel.vue';
import { bossMinutesApi } from '../api';

const route = useRoute();
const router = useRouter();
const tab = ref(String(route.query.tab) === 'minutes' ? 'minutes' : 'schedule');
const shushuBadge = ref(0);

watch(tab, (v) => {
  router.replace({ query: v === 'schedule' ? {} : { tab: v } });
});

onMounted(async () => {
  try {
    const d = await bossMinutesApi.list({ hasShushu: '1', limit: 99 });
    shushuBadge.value = d.shushuCount || d.total || 0;
  } catch {
    shushuBadge.value = 0;
  }
});
</script>

<style scoped>
.tip {
  margin: -4px 0 12px;
  font-size: 13px;
  line-height: 1.5;
}
.boss-tabs :deep(.el-tabs__header) {
  margin-bottom: 12px;
}
.tab-badge {
  margin-left: 6px;
  vertical-align: middle;
}
.tab-badge :deep(.el-badge__content) {
  position: static;
  transform: none;
}
</style>
