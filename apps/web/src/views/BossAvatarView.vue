<template>
  <div class="page">
    <div class="page-title">老板分身</div>
    <div class="muted tip">
      管理员专属日程视图（原工作台「我的日程」）。
      团队「近 7 天来公司」请用
      <router-link to="/office-visits">到岗预约</router-link>
      （开放可来时段 + 成员登记）。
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
