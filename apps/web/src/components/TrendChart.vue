<template>
  <div class="trend">
    <div class="trend-hd">
      <div class="trend-title">{{ title }}</div>
      <div v-if="subtitle" class="muted trend-sub">{{ subtitle }}</div>
    </div>
    <div v-if="legend.length" class="legend">
      <button
        v-for="s in legend"
        :key="s.id"
        type="button"
        class="leg"
        :class="{ off: hidden.has(s.id) }"
        @click="toggle(s.id)"
      >
        <i :style="{ background: s.color }" />
        {{ s.name }}
      </button>
    </div>
    <div v-if="!hasData" class="muted empty">暂无趋势数据</div>
    <svg v-else :viewBox="`0 0 ${W} ${H}`" class="svg" preserveAspectRatio="none">
      <defs>
        <linearGradient v-for="s in visible" :id="`g-${uid}-${s.id}`" :key="'g' + s.id" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" :stop-color="s.color" stop-opacity="0.28" />
          <stop offset="100%" :stop-color="s.color" stop-opacity="0" />
        </linearGradient>
      </defs>
      <!-- grid -->
      <line
        v-for="(gy, i) in gridYs"
        :key="'gy' + i"
        :x1="PAD.l"
        :x2="W - PAD.r"
        :y1="gy"
        :y2="gy"
        class="grid"
      />
      <!-- areas + lines -->
      <template v-for="s in visible" :key="s.id">
        <path :d="areaPath(s.values)" :fill="`url(#g-${uid}-${s.id})`" />
        <path :d="linePath(s.values)" fill="none" :stroke="s.color" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />
      </template>
      <!-- x labels -->
      <text
        v-for="(lb, i) in labelTicks"
        :key="'lb' + i"
        :x="xAt(lb.index)"
        :y="H - 6"
        class="xlabel"
        text-anchor="middle"
      >
        {{ lb.text }}
      </text>
    </svg>
    <div v-if="latestHint" class="hint muted">{{ latestHint }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive } from 'vue';

export type TrendSeries = { id: string; name: string; color: string; values: number[] };

const props = withDefaults(
  defineProps<{
    title: string;
    subtitle?: string;
    labels?: string[];
    series?: TrendSeries[];
  }>(),
  { subtitle: '', labels: () => [], series: () => [] },
);

const W = 640;
const H = 200;
const PAD = { t: 12, r: 12, b: 28, l: 8 };
const uid = Math.random().toString(36).slice(2, 8);
const hidden = reactive(new Set<string>());

const legend = computed(() => props.series || []);
const visible = computed(() => (props.series || []).filter((s) => !hidden.has(s.id)));
const hasData = computed(() => visible.value.some((s) => (s.values || []).some((v) => v > 0)));

const maxY = computed(() => {
  let m = 0;
  for (const s of visible.value) for (const v of s.values || []) if (v > m) m = v;
  return m <= 0 ? 1 : m * 1.12;
});

const gridYs = computed(() => {
  const ys: number[] = [];
  for (let i = 0; i <= 3; i++) {
    ys.push(PAD.t + ((H - PAD.t - PAD.b) * i) / 3);
  }
  return ys;
});

const labelTicks = computed(() => {
  const labels = props.labels || [];
  if (!labels.length) return [] as { index: number; text: string }[];
  const n = labels.length;
  const step = n <= 6 ? 1 : n <= 12 ? 2 : 3;
  const out: { index: number; text: string }[] = [];
  for (let i = 0; i < n; i += step) out.push({ index: i, text: labels[i] });
  if (out[out.length - 1]?.index !== n - 1) out.push({ index: n - 1, text: labels[n - 1] });
  return out;
});

const latestHint = computed(() => {
  const s = visible.value[0];
  const labels = props.labels || [];
  if (!s?.values?.length || !labels.length) return '';
  const i = s.values.length - 1;
  const parts = visible.value.map((x) => `${x.name} ${x.values[i] ?? 0}`);
  return `${labels[i]}：${parts.join(' · ')}`;
});

function toggle(id: string) {
  if (hidden.has(id)) hidden.delete(id);
  else hidden.add(id);
}

function xAt(i: number) {
  const n = Math.max((props.labels || []).length - 1, 1);
  return PAD.l + ((W - PAD.l - PAD.r) * i) / n;
}
function yAt(v: number) {
  const h = H - PAD.t - PAD.b;
  return PAD.t + h - (h * v) / maxY.value;
}
function linePath(values: number[]) {
  if (!values.length) return '';
  return values.map((v, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ');
}
function areaPath(values: number[]) {
  if (!values.length) return '';
  const top = linePath(values);
  const last = values.length - 1;
  return `${top} L${xAt(last).toFixed(1)},${(H - PAD.b).toFixed(1)} L${xAt(0).toFixed(1)},${(H - PAD.b).toFixed(1)} Z`;
}
</script>

<style scoped>
.trend {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.trend-hd {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.trend-title {
  font-weight: 700;
  font-size: 15px;
}
.trend-sub {
  font-size: 12px;
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
}
.leg {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  background: transparent;
  padding: 0;
  cursor: pointer;
  font-size: 12px;
  color: var(--el-text-color-regular);
}
.leg.off {
  opacity: 0.35;
  text-decoration: line-through;
}
.leg i {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  display: inline-block;
}
.svg {
  width: 100%;
  height: 180px;
  display: block;
}
.grid {
  stroke: rgba(15, 23, 42, 0.06);
  stroke-width: 1;
}
.xlabel {
  fill: #8a99b3;
  font-size: 10px;
}
.empty {
  padding: 24px 0;
  text-align: center;
  font-size: 13px;
}
.hint {
  font-size: 12px;
}
.muted {
  color: var(--el-text-color-secondary);
}
</style>
