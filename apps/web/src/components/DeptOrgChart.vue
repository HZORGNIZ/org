<template>
  <!-- 部门架构图：公司 → 一级部门 → 可展开二级部门 → 可展开成员 -->
  <div class="org-chart">
    <div class="org-toolbar">
      <span class="org-title">部门架构</span>
      <el-radio-group v-model="view" size="small">
        <el-radio-button value="chart">架构图</el-radio-button>
        <el-radio-button value="list">列表</el-radio-button>
      </el-radio-group>
    </div>

    <div v-if="view === 'chart'" v-loading="loading" class="org-body">
      <div class="org-root">
        <span class="org-root-name">公司</span>
        <span class="org-root-sub">{{ roots.length }} 个一级部门 · {{ flat.length }} 个部门 · {{ totalMembers }} 名成员</span>
      </div>
      <div class="org-trunk"></div>
      <div class="org-row">
        <div v-for="d in roots" :key="d.id" class="org-branch">
          <div class="org-dept" :class="{ open: isOpen(d.id) }" @click.stop="toggleDept(d)">
            <div class="org-dept-name">{{ d.name }}</div>
            <div class="org-dept-line">负责人：{{ d.leader?.name || '未设置' }}</div>
            <div v-if="d.managerNames?.length" class="org-dept-line">共管：{{ d.managerNames.join('、') }}</div>
            <div class="org-dept-stats">
              <span>成员 <b>{{ d._count?.members ?? 0 }}</b></span>
              <span>项目 <b>{{ d._count?.projectLinks ?? 0 }}</b></span>
              <span v-if="(d.children?.length || d._count?.children || 0) > 0">
                二级 <b>{{ d.children?.length || d._count?.children || 0 }}</b>
              </span>
            </div>
            <div v-if="memberExpanded === d.id" v-loading="loadingMembers" class="org-members" @click.stop>
              <span v-for="m in members" :key="m.id" class="org-member" :class="{ lead: m.id === d.leaderId }">
                {{ m.name }}<i v-if="m.id === d.leaderId">★</i>
              </span>
              <span v-if="!members.length && !loadingMembers" class="org-member-empty">暂无成员</span>
            </div>
            <div class="org-actions" @click.stop>
              <button
                v-if="(d.children?.length || 0) > 0"
                type="button"
                class="org-toggle"
                @click="toggleChildren(d.id)"
              >
                {{ childExpanded === d.id ? '收起二级 ▴' : '展开二级 ▾' }}
              </button>
              <button type="button" class="org-toggle" @click="toggleDept(d)">
                {{ memberExpanded === d.id ? '收起成员 ▴' : '展开成员 ▾' }}
              </button>
            </div>
          </div>

          <!-- 二级部门 -->
          <div v-if="childExpanded === d.id && d.children?.length" class="org-l2">
            <div class="org-l2-trunk"></div>
            <div class="org-l2-row">
              <div v-for="c in d.children" :key="c.id" class="org-l2-branch">
                <div class="org-dept org-dept-l2" :class="{ open: memberExpanded === c.id }" @click.stop="toggleDept(c)">
                  <div class="org-dept-name">{{ c.name }}</div>
                  <div class="org-dept-line">负责人：{{ c.leader?.name || '未设置' }}</div>
                  <div v-if="c.managerNames?.length" class="org-dept-line">共管：{{ c.managerNames.join('、') }}</div>
                  <div class="org-dept-stats">
                    <span>成员 <b>{{ c._count?.members ?? 0 }}</b></span>
                    <span>项目 <b>{{ c._count?.projectLinks ?? 0 }}</b></span>
                  </div>
                  <div v-if="memberExpanded === c.id" v-loading="loadingMembers" class="org-members" @click.stop>
                    <span v-for="m in members" :key="m.id" class="org-member" :class="{ lead: m.id === c.leaderId }">
                      {{ m.name }}<i v-if="m.id === c.leaderId">★</i>
                    </span>
                    <span v-if="!members.length && !loadingMembers" class="org-member-empty">暂无成员</span>
                  </div>
                  <span class="org-toggle">{{ memberExpanded === c.id ? '收起成员 ▴' : '展开成员 ▾' }}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div v-if="!roots.length && !loading" class="org-empty">还没有部门，先在下方列表新增部门</div>
      </div>
    </div>

    <slot v-else />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { departmentsApi } from '../api';

const props = defineProps<{
  /** 父级已加载的部门列表（可选）；传入后跟随父级刷新，不再自拉 */
  departments?: any[] | null;
}>();

const view = ref<'chart' | 'list'>('chart');
const loading = ref(false);
const loadingMembers = ref(false);
const flat = ref<any[]>([]);
const memberExpanded = ref('');
const childExpanded = ref('');
const members = ref<{ id: string; name: string; avatar?: string | null }[]>([]);

const roots = computed(() => {
  const all = flat.value;
  const byParent = new Map<string, any[]>();
  for (const d of all) {
    if (!d.parentId) continue;
    const arr = byParent.get(d.parentId) || [];
    arr.push(d);
    byParent.set(d.parentId, arr);
  }
  return all
    .filter((d) => !d.parentId)
    .map((d) => ({
      ...d,
      children: byParent.get(d.id) || [],
    }));
});

const totalMembers = computed(() =>
  flat.value.reduce((s: number, d: any) => {
    const c = Number(d?._count?.members);
    return s + (Number.isFinite(c) ? c : 0);
  }, 0),
);

function isOpen(id: string) {
  return memberExpanded.value === id || childExpanded.value === id;
}

function applyList(list: any[]) {
  flat.value = Array.isArray(list) ? list : [];
}

async function load() {
  if (props.departments) {
    applyList(props.departments);
    return;
  }
  loading.value = true;
  try {
    applyList((await departmentsApi.list().catch(() => [])) as any[]);
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.departments,
  (v) => {
    if (v) applyList(v);
  },
  { deep: true },
);

onMounted(load);

function toggleChildren(id: string) {
  childExpanded.value = childExpanded.value === id ? '' : id;
}

async function toggleDept(d: any) {
  if (memberExpanded.value === d.id) {
    memberExpanded.value = '';
    members.value = [];
    return;
  }
  memberExpanded.value = d.id;
  members.value = [];
  loadingMembers.value = true;
  try {
    const detail: any = await departmentsApi.detail(d.id);
    members.value = (detail?.members || []).map((m: any) => ({ id: m.id, name: m.name, avatar: m.avatar }));
  } catch {
    members.value = [];
  } finally {
    loadingMembers.value = false;
  }
}

defineExpose({ reload: load });
</script>

<style scoped>
.org-chart {
  margin-bottom: 16px;
}
.org-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}
.org-title {
  font-size: 14px;
  font-weight: 600;
  color: #303133;
}
.org-body {
  border: 1px solid #dbe5f2;
  border-radius: 12px;
  padding: 20px 16px 16px;
  background: #f7faff;
}
.org-root {
  width: fit-content;
  margin: 0 auto;
  background: #1b4fa8;
  color: #fff;
  border-radius: 10px;
  padding: 8px 22px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}
.org-root-name {
  font-size: 15px;
  font-weight: 700;
}
.org-root-sub {
  font-size: 12px;
  color: rgba(255, 255, 255, 0.78);
}
.org-trunk {
  width: 1px;
  height: 18px;
  background: #9dbbe8;
  margin: 0 auto;
}
.org-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  padding-top: 18px;
  position: relative;
}
.org-row::before {
  content: '';
  position: absolute;
  top: 0;
  left: 4%;
  right: 4%;
  height: 1px;
  background: #9dbbe8;
}
.org-branch {
  flex: 1 1 240px;
  min-width: 240px;
  max-width: 340px;
  position: relative;
}
.org-branch::before {
  content: '';
  position: absolute;
  top: -18px;
  left: 50%;
  width: 1px;
  height: 18px;
  background: #9dbbe8;
}
.org-dept {
  position: relative;
  background: #fff;
  border: 1px solid #c6d9f3;
  border-radius: 10px;
  padding: 10px 12px;
  cursor: pointer;
  transition: box-shadow 0.15s, border-color 0.15s;
}
.org-dept:hover {
  border-color: #428bff;
  box-shadow: 0 2px 10px rgba(66, 139, 255, 0.14);
}
.org-dept.open {
  border-color: #1b4fa8;
}
.org-dept-l2 {
  background: #fbfcff;
  border-style: dashed;
}
.org-dept-name {
  font-size: 14px;
  font-weight: 600;
  color: #1f2d3d;
}
.org-dept-line {
  font-size: 12px;
  color: #66738a;
  margin-top: 3px;
}
.org-dept-stats {
  display: flex;
  gap: 12px;
  margin-top: 6px;
  font-size: 12px;
  color: #66738a;
  flex-wrap: wrap;
}
.org-dept-stats b {
  color: #1b4fa8;
}
.org-members {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed #d5e2f5;
  min-height: 24px;
}
.org-member {
  font-size: 12px;
  color: #344563;
  background: #eef4ff;
  border-radius: 12px;
  padding: 2px 10px;
}
.org-member.lead {
  background: #1b4fa8;
  color: #fff;
}
.org-member i {
  font-style: normal;
  margin-left: 2px;
}
.org-member-empty {
  font-size: 12px;
  color: #a0a6b1;
}
.org-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}
.org-toggle {
  display: inline-block;
  border: none;
  background: none;
  padding: 0;
  font-size: 12px;
  color: #428bff;
  cursor: pointer;
}
.org-l2 {
  margin-top: 8px;
}
.org-l2-trunk {
  width: 1px;
  height: 10px;
  background: #9dbbe8;
  margin: 0 auto;
}
.org-l2-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.org-l2-branch {
  position: relative;
  padding-left: 12px;
}
.org-l2-branch::before {
  content: '';
  position: absolute;
  left: 0;
  top: 18px;
  width: 10px;
  height: 1px;
  background: #9dbbe8;
}
.org-empty {
  width: 100%;
  text-align: center;
  color: #909399;
  font-size: 13px;
  padding: 8px 0;
}
@media (max-width: 767.98px) {
  .org-row {
    flex-direction: column;
  }
  .org-row::before {
    display: none;
  }
  .org-branch {
    max-width: none;
  }
  .org-branch::before {
    display: none;
  }
}
</style>
