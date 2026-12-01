<template>
  <div class="page">
    <div class="page-title">老板分身</div>
    <div class="muted tip">
      管理员专属日程：用时间轴记事项与外出（不再管开放可约）。
      团队来公司请用
      <router-link to="/office-visits">到岗预约</router-link>。
    </div>
    <MyScheduleTab />
  </div>
</template>

<script setup lang="ts">
import MyScheduleTab from '../components/MyScheduleTab.vue';
</script>

<style scoped>
.tip {
  margin: -4px 0 12px;
  font-size: 13px;
  line-height: 1.5;
}
</style>
