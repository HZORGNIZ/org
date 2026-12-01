<template>
  <div v-if="score" class="report">
    <div class="hero">
      <div class="hero-text">
        <div class="eyebrow">{{ periodLabel }} · {{ kindLabel }}评估报告</div>
        <h2 class="title">{{ title }}</h2>
        <p v-if="score.comment" class="lead">{{ score.comment }}</p>
        <div v-if="score.rankCompany" class="ranks">
          公司第 <b>{{ score.rankCompany }}</b> 名
          <template v-if="score.rankDept"> · 部门内第 <b>{{ score.rankDept }}</b> 名</template>
        </div>
      </div>
      <div class="score-ring" :style="{ '--p': score.totalScore }">
        <span class="num">{{ score.totalScore }}</span>
        <span class="unit">综合分</span>
      </div>
    </div>

    <div class="dims">
      <div v-for="d in dims" :key="d.key" class="dim">
        <div class="dim-top">
          <span>{{ d.label }}</span>
          <b>{{ d.value }}</b>
        </div>
        <div class="bar"><i :style="{ width: Math.max(0, Math.min(100, d.value)) + '%' }" /></div>
      </div>
    </div>

    <div v-if="score.reportMd" class="section">
      <div class="sec-title">完整报告</div>
      <div class="md" v-html="renderedMd" />
    </div>

    <div v-if="members.length" class="section">
      <div class="sec-title">成员整体情况</div>
      <div class="people">
        <div v-for="m in members" :key="m.userId || m.name" class="person" @click="$emit('open-user', m)">
          <div class="p-name">{{ m.name || m.userName }}</div>
          <div class="p-score">{{ m.score ?? m.totalScore ?? '—' }}</div>
          <div class="p-meta muted">
            到岗 {{ m.attendDays ?? m.dimAttendance ?? '—' }}
            · 任务 {{ m.dimTask ?? '—' }}
          </div>
        </div>
      </div>
    </div>

    <div v-if="deptUsers.length" class="section">
      <div class="sec-title">部门成员</div>
      <el-table :data="deptUsers" size="small" max-height="360" @row-click="(row: any) => $emit('open-user', row)">
        <el-table-column label="#" prop="rankDept" width="50" />
        <el-table-column label="成员" prop="userName" min-width="100" />
        <el-table-column label="综合分" prop="totalScore" width="80" sortable />
        <el-table-column label="到岗" prop="dimAttendance" width="70" />
        <el-table-column label="日报" prop="dimDaily" width="70" />
        <el-table-column label="任务" prop="dimTask" width="70" />
      </el-table>
    </div>

    <div v-if="deptProjects.length" class="section">
      <div class="sec-title">关联项目</div>
      <div class="proj-grid">
        <button
          v-for="p in deptProjects"
          :key="p.projectId"
          type="button"
          class="proj-card"
          @click="$emit('open-project', p)"
        >
          <div class="proj-name">{{ p.projectName }}</div>
          <div class="proj-score">{{ p.totalScore }}</div>
          <div class="muted">排期 {{ p.dimSchedule }} · 任务 {{ p.dimTask }} · 完整度 {{ p.dimCompleteness }}</div>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  kind: 'user' | 'project' | 'department';
  title: string;
  periodType?: string;
  periodKey?: string;
  score: any;
  members?: any[];
  deptUsers?: any[];
  deptProjects?: any[];
}>();

defineEmits<{
  (e: 'open-user', row: any): void;
  (e: 'open-project', row: any): void;
}>();

const periodLabel = computed(() => {
  const k = props.periodKey || '';
  if ((props.periodType || '').toUpperCase() === 'WEEK' || /W\d{2}/i.test(k)) return `周度 ${k}`;
  return `月度 ${k}`;
});

const kindLabel = computed(() =>
  props.kind === 'user' ? '个人' : props.kind === 'project' ? '项目' : '部门',
);

const dims = computed(() => {
  const s = props.score || {};
  if (props.kind === 'user') {
    return [
      { key: 'a', label: '到岗', value: s.dimAttendance ?? 0 },
      { key: 'd', label: '日报', value: s.dimDaily ?? 0 },
      { key: 't', label: '任务', value: s.dimTask ?? 0 },
      { key: 'c', label: '贡献', value: s.dimContribute ?? 0 },
      { key: 'f', label: '完整度', value: s.dimCompleteness ?? 0 },
    ];
  }
  if (props.kind === 'project') {
    return [
      { key: 's', label: '排期', value: s.dimSchedule ?? 0 },
      { key: 't', label: '任务', value: s.dimTask ?? 0 },
      { key: 'f', label: '完整度', value: s.dimCompleteness ?? 0 },
      { key: 'a', label: '到岗', value: s.dimAttendance ?? 0 },
    ];
  }
  return [
    { key: 'p', label: '人员执行', value: s.dimPeople ?? 0 },
    { key: 'j', label: '项目推进', value: s.dimProjects ?? 0 },
    { key: 'd', label: '纪律', value: s.dimDiscipline ?? 0 },
  ];
});

const members = computed(() => props.members || []);
const deptUsers = computed(() => props.deptUsers || []);
const deptProjects = computed(() => props.deptProjects || []);

/** 轻量 Markdown→HTML（标题/表格/列表/粗体） */
const renderedMd = computed(() => {
  const raw = String(props.score?.reportMd || '');
  if (!raw) return '';
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inTable = false;
  for (const line of lines) {
    const t = line.trim();
    if (/^\|/.test(t) && /---/.test(t) && !/[^\-|:\s]/.test(t.replace(/\|/g, ''))) {
      continue;
    }
    if (t.startsWith('|')) {
      if (!inTable) {
        out.push('<table class="md-table">');
        inTable = true;
      }
      const cells = t.split('|').slice(1, -1).map((c) => c.trim());
      const isHeader = out[out.length - 1] === '<table class="md-table">';
      const tag = isHeader ? 'th' : 'td';
      out.push('<tr>' + cells.map((c) => `<${tag}>${inline(c)}</${tag}>`).join('') + '</tr>');
      continue;
    }
    if (inTable) {
      out.push('</table>');
      inTable = false;
    }
    if (t.startsWith('### ')) out.push(`<h4>${esc(t.slice(4))}</h4>`);
    else if (t.startsWith('## ')) out.push(`<h3>${esc(t.slice(3))}</h3>`);
    else if (t.startsWith('# ')) out.push(`<h2>${esc(t.slice(2))}</h2>`);
    else if (t.startsWith('- ')) out.push(`<li>${inline(t.slice(2))}</li>`);
    else if (!t) out.push('<div class="gap"></div>');
    else out.push(`<p>${inline(t)}</p>`);
  }
  if (inTable) out.push('</table>');
  return out.join('\n');
});
</script>

<style scoped>
.report {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.hero {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  align-items: stretch;
  padding: 18px 20px;
  border-radius: 14px;
  background:
    radial-gradient(1200px 200px at 0% 0%, rgba(66, 139, 255, 0.18), transparent 55%),
    linear-gradient(135deg, #0f3572 0%, #1b4fa8 55%, #428bff 120%);
  color: #fff;
}
.eyebrow {
  font-size: 12px;
  opacity: 0.85;
  letter-spacing: 0.04em;
}
.title {
  margin: 6px 0 8px;
  font-size: 22px;
  font-weight: 700;
}
.lead {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
  opacity: 0.95;
  max-width: 640px;
}
.ranks {
  margin-top: 10px;
  font-size: 13px;
  opacity: 0.9;
}
.score-ring {
  width: 104px;
  height: 104px;
  border-radius: 50%;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  background: conic-gradient(#8cc2ff calc(var(--p) * 1%), rgba(255, 255, 255, 0.18) 0);
  box-shadow: inset 0 0 0 8px rgba(15, 53, 114, 0.35);
}
.score-ring .num {
  font-size: 28px;
  font-weight: 800;
  line-height: 1;
}
.score-ring .unit {
  font-size: 11px;
  opacity: 0.85;
}
.dims {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 10px;
}
.dim {
  background: #f5f8fd;
  border: 1px solid #e5edf8;
  border-radius: 10px;
  padding: 10px 12px;
}
.dim-top {
  display: flex;
  justify-content: space-between;
  font-size: 13px;
  margin-bottom: 8px;
}
.dim-top b {
  font-size: 18px;
  color: #1b4fa8;
}
.bar {
  height: 6px;
  border-radius: 99px;
  background: #e6eef8;
  overflow: hidden;
}
.bar i {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #1b4fa8, #428bff);
}
.section {
  border: 1px solid #e8eef6;
  border-radius: 12px;
  padding: 14px;
  background: #fff;
}
.sec-title {
  font-weight: 700;
  margin-bottom: 10px;
  font-size: 14px;
}
.md :deep(h2),
.md :deep(h3),
.md :deep(h4) {
  margin: 12px 0 6px;
  color: #123e86;
}
.md :deep(p),
.md :deep(li) {
  font-size: 13px;
  line-height: 1.65;
  margin: 4px 0;
}
.md :deep(.md-table) {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  margin: 8px 0;
}
.md :deep(.md-table th),
.md :deep(.md-table td) {
  border: 1px solid #e5edf8;
  padding: 6px 8px;
  text-align: left;
}
.md :deep(.gap) {
  height: 6px;
}
.people {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 8px;
}
.person {
  border: 1px solid #e8eef6;
  border-radius: 10px;
  padding: 10px;
  background: #fafcff;
  cursor: pointer;
  text-align: left;
}
.person:hover {
  border-color: #8cc2ff;
}
.p-name {
  font-weight: 600;
  font-size: 13px;
}
.p-score {
  font-size: 22px;
  font-weight: 700;
  color: #1b4fa8;
  margin: 4px 0;
}
.p-meta {
  font-size: 12px;
}
.proj-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 8px;
}
.proj-card {
  border: 1px solid #e8eef6;
  border-radius: 10px;
  padding: 12px;
  background: #fff;
  text-align: left;
  cursor: pointer;
}
.proj-card:hover {
  border-color: #8cc2ff;
}
.proj-name {
  font-weight: 600;
  font-size: 14px;
}
.proj-score {
  font-size: 24px;
  font-weight: 700;
  color: #1b4fa8;
  margin: 4px 0;
}
.muted {
  color: #909399;
}
@media (max-width: 767.98px) {
  .hero {
    flex-direction: column;
  }
  .score-ring {
    align-self: flex-end;
  }
}
</style>
