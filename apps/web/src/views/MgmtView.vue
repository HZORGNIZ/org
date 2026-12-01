<template>
  <div class="page">
    <div class="page-title">真人管理工作台</div>

    <el-tabs v-model="tab" class="mgmt-tabs" @tab-change="onTabChange">
      <el-tab-pane label="人员到岗" name="attendance" />
      <el-tab-pane label="部门到岗" name="department" />
      <el-tab-pane label="项目到岗" name="project" />
      <el-tab-pane label="成员实践计划一览" name="practice" />
    </el-tabs>

    <!-- 成员实践计划一览：读取全员「我的实践/培训时间」周循环模板 -->
    <div v-if="tab === 'practice'" class="page-card att-card">
      <div class="att-toolbar">
        <div class="att-left">
          <el-radio-group v-model="practiceDim" size="small">
            <el-radio-button value="day">按天看谁来</el-radio-button>
            <el-radio-button value="person">按人员</el-radio-button>
            <el-radio-button value="department">按部门</el-radio-button>
            <el-radio-button value="project">按项目</el-radio-button>
          </el-radio-group>
        </div>
        <div class="att-right">
          <el-button :loading="loading" @click="load">刷新</el-button>
        </div>
      </div>
      <div class="att-summary muted" v-if="practiceData">
        今天 {{ practiceData.todayLabel }} · 已排计划
        <b>{{ practiceData.summary.plannedPeople }}</b> / {{ practiceData.summary.peopleTotal }} 人 · 周合计
        <b>{{ practiceData.summary.totalSlots }}</b> 段 /
        <b>{{ practiceData.summary.totalHours }}</b> 小时
        <span class="att-hint">口径：成员在「工作管理 → 我的实践/培训时间」维护的每周循环时段（只读）</span>
      </div>
      <div v-loading="loading">
        <!-- 按天 -->
        <div v-if="practiceDim === 'day'" class="pp-days">
          <div
            v-for="d in practiceData?.days || []"
            :key="'ppd-' + d.weekday"
            class="pp-day"
            :class="{ today: d.isToday }"
          >
            <div class="pp-day-head">
              <b>{{ d.label }}</b>
              <el-tag v-if="d.isToday" size="small" type="success" effect="plain">今天</el-tag>
              <span class="muted">{{ d.count }} 人 · {{ d.totalHours }}h</span>
            </div>
            <div v-if="!d.people.length" class="muted empty">无人排实践</div>
            <div v-else class="pp-people">
              <div v-for="p in d.people" :key="p.id" class="pp-person">
                <b>{{ p.name }}</b>
                <span>{{ p.ranges.join('、') }}</span>
                <span class="muted">{{ p.departmentName }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 按人员 -->
        <el-table
          v-else-if="practiceDim === 'person'"
          :data="practicePeopleRows"
          size="small"
          stripe
          empty-text="暂无成员"
        >
          <el-table-column prop="name" label="成员" width="100" fixed />
          <el-table-column prop="departmentName" label="部门" width="120" />
          <el-table-column label="项目" min-width="140">
            <template #default="{ row }">
              <span class="muted">{{ row.projectNames || '—' }}</span>
            </template>
          </el-table-column>
          <el-table-column
            v-for="(lab, i) in practiceData?.weekdayLabels || []"
            :key="'ppc-' + i"
            :label="lab"
            min-width="110"
          >
            <template #default="{ row }">
              <span :class="{ muted: !row.weekdays[i]?.ranges?.length }">
                {{ row.weekdays[i]?.ranges?.join('、') || '—' }}
              </span>
            </template>
          </el-table-column>
          <el-table-column label="周合计" width="90">
            <template #default="{ row }">{{ row.totalSlots }} 段 / {{ row.totalHours }}h</template>
          </el-table-column>
        </el-table>

        <!-- 按部门 / 按项目 -->
        <div v-else class="pp-groups">
          <div v-for="g in practiceGroups" :key="g.id" class="pp-group">
            <div class="pp-group-head">
              <b>{{ g.name }}</b>
              <span class="muted">在册 {{ g.peopleCount }} · 已排 {{ g.plannedCount }} · {{ g.totalHours }}h/周</span>
            </div>
            <div class="pp-group-days">
              <div
                v-for="d in g.days"
                :key="g.id + '-' + d.weekday"
                class="pp-mini-day"
                :class="{ today: d.isToday, empty: !d.count }"
              >
                <div class="pp-mini-lab">{{ d.label }}<span v-if="d.isToday" class="pp-mini-today">今</span></div>
                <div v-if="!d.count" class="muted">—</div>
                <div v-else class="pp-mini-list">
                  <div v-for="p in d.people" :key="p.id">
                    {{ p.name }}
                    <span class="muted">{{ p.ranges.join('、') }}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div v-if="!practiceGroups.length" class="muted empty">暂无数据</div>
        </div>
      </div>
    </div>

    <div v-else class="page-card att-card">
      <div class="att-toolbar">
        <div class="att-left">
          <template v-if="tab === 'project' && view === 'week'">
            <el-button-group>
              <el-button :disabled="loading" @click="shiftWeek(-1)">上周</el-button>
              <el-button :disabled="loading || isCurrentWeek" @click="shiftWeek(1)">下周</el-button>
            </el-button-group>
            <el-date-picker
              v-model="weekAnchor"
              type="date"
              value-format="YYYY-MM-DD"
              :clearable="false"
              :disabled="loading"
              placeholder="选择周内日期"
              class="att-month"
              @change="onWeekAnchorChange"
            />
            <el-button :disabled="loading || isCurrentWeek" @click="goThisWeek">本周</el-button>
            <el-date-picker
              v-model="month"
              type="month"
              value-format="YYYY-MM"
              :clearable="false"
              :disabled="loading"
              placeholder="简报月份"
              class="att-month"
              @change="load"
            />
          </template>
          <template v-else>
            <el-button-group>
              <el-button :disabled="loading" @click="shiftMonth(-1)">上月</el-button>
              <el-button :disabled="loading || isCurrentMonth" @click="shiftMonth(1)">下月</el-button>
            </el-button-group>
            <el-date-picker
              v-model="month"
              type="month"
              value-format="YYYY-MM"
              :clearable="false"
              :disabled="loading"
              placeholder="选择月份"
              class="att-month"
              @change="load"
            />
            <el-button :disabled="loading || isCurrentMonth" @click="goThisMonth">本月</el-button>
          </template>
        </div>
        <div class="att-right">
          <el-radio-group v-model="view" size="small" @change="onViewChange">
            <el-radio-button value="calendar">月历</el-radio-button>
            <el-radio-button value="list">列表</el-radio-button>
            <el-radio-button value="timeline">时间轴</el-radio-button>
            <el-radio-button v-if="tab === 'project'" value="week">周视图</el-radio-button>
          </el-radio-group>
        </div>
      </div>

      <!-- 项目到岗 · 可群发简报 -->
      <div v-if="tab === 'project' && projectBrief" class="brief-box">
        <div class="brief-head">
          <b>项目到岗简报</b>
          <span class="muted">规则汇总 · 可复制后群发</span>
          <el-button size="small" type="primary" plain @click="copyBrief">复制全文</el-button>
        </div>
        <pre class="brief-text">{{ projectBrief }}</pre>
      </div>

      <div class="att-summary muted">
        <template v-if="personData && tab === 'attendance'">
          {{ personData.month }} · 有工时日报
          <b>{{ activeDayCount }}</b> 天 · 人次
          <b>{{ personData.monthCount }}</b> · 合计工时
          <b>{{ personData.monthHours }}</b> 小时
          <span class="att-hint">口径：已发布日报；未填工时按 1 小时计，显式 0 不计</span>
        </template>
        <template v-else-if="entityData && tab !== 'attendance'">
          {{ entityData.month }} · 有到岗
          <b>{{ entityData.monthEntityCount }}</b> 个{{ entityNoun }} · 有工时日报
          <b>{{ activeDayCount }}</b> 天 · 人次
          <b>{{ entityData.monthCount }}</b> · 合计工时
          <b>{{ entityData.monthHours }}</b> 小时
          <span class="att-hint">
            {{
              tab === 'department'
                ? '口径：已发布日报；未填工时按 1 小时计；按当前所属部门'
                : '口径：已发布日报；未填工时按 1 小时计；优先日报归属项目，否则按项目名册（含负责人）计入各所属项目'
            }}
          </span>
          <div v-if="entityData.entities.length" class="entity-chips">
            <el-tag
              v-for="e in entityData.entities"
              :key="e.id"
              size="small"
              effect="plain"
              type="info"
            >
              {{ e.name }}
            </el-tag>
          </div>
        </template>
        <template v-else>加载中…</template>
      </div>

      <div v-loading="loading">
        <!-- 人员 · 月历 -->
        <template v-if="tab === 'attendance'">
          <div v-if="view === 'calendar'" class="cal">
            <div v-for="w in WEEKDAYS" :key="'ph-' + w" class="cal-head muted">{{ w }}</div>
            <div
              v-for="(cell, i) in personCalendarCells"
              :key="'pc-' + i"
              class="cal-cell"
              :class="{
                empty: !cell,
                today: cell?.date === personData?.today,
                active: cell && cell.count > 0,
                selected: cell && selectedDate === cell.date,
              }"
              @click="cell && openPersonDay(cell)"
            >
              <template v-if="cell">
                <div class="cal-day">{{ Number(cell.date.slice(-2)) }}</div>
                <div class="cal-count" :class="{ zero: !cell.count }">
                  {{ cell.count ? `${cell.count} 人` : '—' }}
                </div>
                <el-tooltip v-if="cell.count" placement="top" :show-after="200" :content="peopleTip(cell)">
                  <div class="cal-names">{{ namesPreview(cell) }}</div>
                </el-tooltip>
                <div v-else class="cal-names muted">无到岗</div>
              </template>
            </div>
          </div>

          <el-table
            v-else-if="view === 'list'"
            :data="personActiveDays"
            size="small"
            stripe
            empty-text="本月暂无到岗记录"
          >
            <el-table-column label="日期" width="120">
              <template #default="{ row }">
                <span :class="{ 'is-today': row.date === personData?.today }">{{ row.date }}</span>
                <el-tag
                  v-if="row.date === personData?.today"
                  size="small"
                  type="primary"
                  effect="plain"
                  class="today-tag"
                >
                  今天
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="人数" width="80" prop="count" />
            <el-table-column label="合计工时" width="100">
              <template #default="{ row }">{{ row.totalHours }} h</template>
            </el-table-column>
            <el-table-column label="名单" min-width="280">
              <template #default="{ row }">
                <el-tooltip placement="top" :show-after="200" :content="peopleTip(row)">
                  <div class="list-names">
                    <el-tag
                      v-for="p in row.people.slice(0, 8)"
                      :key="p.id"
                      size="small"
                      effect="plain"
                      class="name-tag"
                      @click="$router.push('/members/' + p.id)"
                    >
                      {{ p.name }} {{ p.hours }}h
                    </el-tag>
                    <el-tag v-if="row.people.length > 8" size="small" type="info" effect="plain">
                      +{{ row.people.length - 8 }}
                    </el-tag>
                  </div>
                </el-tooltip>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="90" fixed="right">
              <template #default="{ row }">
                <el-button size="small" text type="primary" @click="openPersonDay(row)">明细</el-button>
              </template>
            </el-table-column>
          </el-table>

          <div v-else class="tl">
            <div v-if="!personActiveDays.length" class="muted empty">本月暂无到岗记录</div>
            <div v-for="row in personActiveDays" :key="row.date" class="tl-item" @click="openPersonDay(row)">
              <div class="tl-rail">
                <span class="tl-dot" :class="{ today: row.date === personData?.today }" />
                <span class="tl-line" />
              </div>
              <div class="tl-body">
                <div class="tl-head">
                  <b :class="{ 'is-today': row.date === personData?.today }">{{ row.date }}</b>
                  <el-tag size="small" type="success" effect="plain">{{ row.count }} 人</el-tag>
                  <el-tag size="small" type="info" effect="plain">{{ row.totalHours }} h</el-tag>
                  <el-tag v-if="row.date === personData?.today" size="small" type="primary" effect="plain">今天</el-tag>
                </div>
                <el-tooltip placement="top" :show-after="200" :content="peopleTip(row)">
                  <div class="tl-people">
                    <span
                      v-for="p in row.people"
                      :key="p.id"
                      class="tl-chip"
                      @click.stop="$router.push('/members/' + p.id)"
                    >
                      {{ p.name }}<i>{{ p.hours }}h</i>
                    </span>
                  </div>
                </el-tooltip>
              </div>
            </div>
          </div>
        </template>

        <!-- 部门 / 项目 · 月历等 -->
        <template v-else>
          <!-- 项目 · 周视图全量矩阵 -->
          <div v-if="tab === 'project' && view === 'week'" class="week-wrap">
            <div class="att-summary muted" style="margin-top: 0">
              <template v-if="projectWeek">
                {{ projectWeek.label }} · {{ projectWeek.start }}～{{ projectWeek.end }} · 有到岗项目
                <b>{{ projectWeek.projectHits }}</b> · 人次
                <b>{{ projectWeek.personVisits }}</b> · 工时
                <b>{{ projectWeek.hours }}</b>
                <span class="att-hint">全量未归档项目按部门分组；格内为人次</span>
              </template>
              <template v-else>加载中…</template>
            </div>
            <div v-for="group in projectWeekGroups" :key="group.dept" class="week-group">
              <div class="week-group-title">{{ group.dept }}（{{ group.rows.length }}）</div>
              <el-table :data="group.rows" size="small" border class="week-table" empty-text="无项目">
                <el-table-column label="项目" min-width="160" fixed>
                  <template #default="{ row }">
                    <span :class="{ 'zero-row': row.monthPersonVisits === 0 }">{{ row.name }}</span>
                    <el-tag v-if="row.monthPersonVisits === 0" size="small" type="info" effect="plain" class="zero-tag">本月0</el-tag>
                  </template>
                </el-table-column>
                <el-table-column
                  v-for="(date, idx) in projectWeek?.dates || []"
                  :key="date"
                  :label="WEEKDAYS[idx]"
                  width="72"
                  align="center"
                >
                  <template #header>
                    <div>{{ WEEKDAYS[idx] }}</div>
                    <div class="muted week-date-h">{{ date.slice(5) }}</div>
                  </template>
                  <template #default="{ row }">
                    <button
                      v-if="row.weekDays?.[date]?.count"
                      type="button"
                      class="week-cell-btn"
                      @click="openProjectWeekCell(row, date)"
                    >
                      {{ row.weekDays[date].count }}人
                    </button>
                    <span v-else class="muted">—</span>
                  </template>
                </el-table-column>
                <el-table-column label="本周" width="64" align="center" prop="weekPersonVisits" />
                <el-table-column label="本月" width="64" align="center" prop="monthPersonVisits" />
              </el-table>
            </div>
            <div v-if="!projectWeekGroups.length" class="muted empty">暂无未归档项目</div>
          </div>

          <div v-else-if="view === 'calendar'" class="cal">
            <div v-for="w in WEEKDAYS" :key="'eh-' + w" class="cal-head muted">{{ w }}</div>
            <div
              v-for="(cell, i) in entityCalendarCells"
              :key="'ec-' + i"
              class="cal-cell"
              :class="{
                empty: !cell,
                today: cell?.date === entityData?.today,
                active: cell && cell.count > 0,
                selected: cell && selectedDate === cell.date,
              }"
              @click="cell && openEntityDay(cell)"
            >
              <template v-if="cell">
                <div class="cal-day">{{ Number(cell.date.slice(-2)) }}</div>
                <div class="cal-count" :class="{ zero: !cell.count }">
                  {{ cell.count ? `${cell.count} ${entityNoun}` : '—' }}
                </div>
                <el-tooltip
                  v-if="cell.count"
                  placement="top"
                  :show-after="200"
                  :content="entityTip(cell)"
                >
                  <div class="cal-names">{{ entityNamesPreview(cell) }}</div>
                </el-tooltip>
                <div v-else class="cal-names muted">无到岗</div>
              </template>
            </div>
          </div>

          <el-table
            v-else-if="view === 'list'"
            :data="entityActiveDays"
            size="small"
            stripe
            empty-text="本月暂无到岗记录"
          >
            <el-table-column label="日期" width="120">
              <template #default="{ row }">
                <span :class="{ 'is-today': row.date === entityData?.today }">{{ row.date }}</span>
                <el-tag
                  v-if="row.date === entityData?.today"
                  size="small"
                  type="primary"
                  effect="plain"
                  class="today-tag"
                >
                  今天
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column :label="entityNoun + '数'" width="90" prop="count" />
            <el-table-column label="合计工时" width="100">
              <template #default="{ row }">{{ row.totalHours }} h</template>
            </el-table-column>
            <el-table-column :label="entityNoun + '名单'" min-width="280">
              <template #default="{ row }">
                <el-tooltip placement="top" :show-after="200" :content="entityTip(row)">
                  <div class="list-names">
                    <el-tag
                      v-for="e in row.entities.slice(0, 8)"
                      :key="e.id"
                      size="small"
                      effect="plain"
                    >
                      {{ e.name }} {{ e.count }}人
                    </el-tag>
                    <el-tag v-if="row.entities.length > 8" size="small" type="info" effect="plain">
                      +{{ row.entities.length - 8 }}
                    </el-tag>
                  </div>
                </el-tooltip>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="90" fixed="right">
              <template #default="{ row }">
                <el-button size="small" text type="primary" @click="openEntityDay(row)">明细</el-button>
              </template>
            </el-table-column>
          </el-table>

          <div v-else class="tl">
            <div v-if="!entityActiveDays.length" class="muted empty">本月暂无到岗记录</div>
            <div v-for="row in entityActiveDays" :key="row.date" class="tl-item" @click="openEntityDay(row)">
              <div class="tl-rail">
                <span class="tl-dot" :class="{ today: row.date === entityData?.today }" />
                <span class="tl-line" />
              </div>
              <div class="tl-body">
                <div class="tl-head">
                  <b :class="{ 'is-today': row.date === entityData?.today }">{{ row.date }}</b>
                  <el-tag size="small" type="success" effect="plain">{{ row.count }} {{ entityNoun }}</el-tag>
                  <el-tag size="small" type="info" effect="plain">{{ row.totalHours }} h</el-tag>
                  <el-tag v-if="row.date === entityData?.today" size="small" type="primary" effect="plain">今天</el-tag>
                </div>
                <el-tooltip placement="top" :show-after="200" :content="entityTip(row)">
                  <div class="tl-people">
                    <span v-for="e in row.entities" :key="e.id" class="tl-chip">
                      {{ e.name }}<i>{{ e.count }}人 · {{ e.totalHours }}h</i>
                    </span>
                  </div>
                </el-tooltip>
              </div>
            </div>
          </div>
        </template>
      </div>
    </div>

    <!-- 人员明细 -->
    <el-drawer
      v-model="personDayVisible"
      :title="selectedDate ? `${selectedDate} 到岗明细` : '到岗明细'"
      size="min(480px, 96vw)"
    >
      <template v-if="selectedPersonDay">
        <div class="day-meta muted">
          {{ selectedPersonDay.count }} 人 · 合计 {{ selectedPersonDay.totalHours }} 小时
        </div>
        <el-table :data="selectedPersonDay.people" size="small" empty-text="无人到岗">
          <el-table-column label="姓名" min-width="100">
            <template #default="{ row }">
              <a class="name-link" @click="$router.push('/members/' + row.id)">{{ row.name }}</a>
            </template>
          </el-table-column>
          <el-table-column label="部门" min-width="120">
            <template #default="{ row }">{{ row.departmentName || '—' }}</template>
          </el-table-column>
          <el-table-column label="工时" width="80">
            <template #default="{ row }">{{ row.hours }} h</template>
          </el-table-column>
        </el-table>
      </template>
    </el-drawer>

    <!-- 部门/项目明细 -->
    <el-drawer
      v-model="entityDayVisible"
      :title="selectedDate ? `${selectedDate} ${entityNoun}到岗明细` : '到岗明细'"
      size="min(560px, 96vw)"
    >
      <template v-if="selectedEntityDay">
        <div class="day-meta muted">
          {{ selectedEntityDay.count }} {{ entityNoun }} · 合计 {{ selectedEntityDay.totalHours }} 小时
        </div>
        <div v-for="e in selectedEntityDay.entities" :key="e.id" class="entity-block">
          <div class="entity-block-head">
            <b>{{ e.name }}</b>
            <span class="muted">{{ e.count }} 人 · {{ e.totalHours }} h</span>
          </div>
          <el-table :data="e.people" size="small" empty-text="无人">
            <el-table-column label="姓名" min-width="100">
              <template #default="{ row }">
                <a class="name-link" @click="$router.push('/members/' + row.id)">{{ row.name }}</a>
              </template>
            </el-table-column>
            <el-table-column v-if="tab === 'project'" label="部门" min-width="120">
              <template #default="{ row }">{{ row.departmentName || '—' }}</template>
            </el-table-column>
            <el-table-column label="工时" width="80">
              <template #default="{ row }">{{ row.hours }} h</template>
            </el-table-column>
          </el-table>
        </div>
      </template>
    </el-drawer>

    <!-- 周视图单格明细 -->
    <el-drawer
      v-model="weekCellVisible"
      :title="weekCellTitle"
      size="min(480px, 96vw)"
    >
      <template v-if="weekCellPeople">
        <div class="day-meta muted">{{ weekCellPeople.length }} 人</div>
        <el-table :data="weekCellPeople" size="small" empty-text="无人到岗">
          <el-table-column label="姓名" min-width="100">
            <template #default="{ row }">
              <a class="name-link" @click="$router.push('/members/' + row.id)">{{ row.name }}</a>
            </template>
          </el-table-column>
          <el-table-column label="部门" min-width="120">
            <template #default="{ row }">{{ row.departmentName || '—' }}</template>
          </el-table-column>
          <el-table-column label="工时" width="80">
            <template #default="{ row }">{{ row.hours }} h</template>
          </el-table-column>
        </el-table>
      </template>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { mgmtApi } from '../api';

type Person = { id: string; name: string; hours: number; departmentName: string | null };
type PersonDay = { date: string; count: number; totalHours: number; people: Person[] };
type PersonPayload = {
  month: string;
  today: string;
  dayCount: number;
  monthCount: number;
  monthHours: number;
  days: PersonDay[];
};

type EntityBucket = {
  id: string;
  name: string;
  count: number;
  totalHours: number;
  people: Person[];
};
type EntityDay = { date: string; count: number; totalHours: number; entities: EntityBucket[] };
type ProjectWeekDay = { count: number; totalHours: number; people: Person[] } | null;
type ProjectRow = {
  id: string;
  name: string;
  departmentNames: string[];
  primaryDepartmentName: string;
  monthPersonVisits: number;
  monthActiveDays: number;
  monthHours: number;
  weekPersonVisits: number;
  weekHours: number;
  weekDays: Record<string, ProjectWeekDay>;
};
type EntityPayload = {
  month: string;
  today: string;
  dayCount: number;
  monthEntityCount: number;
  monthCount: number;
  monthHours: number;
  entities: { id: string; name: string }[];
  days: EntityDay[];
  week?: {
    start: string;
    end: string;
    dates: string[];
    label: string;
    projectHits: number;
    personVisits: number;
    hours: number;
  };
  projects?: ProjectRow[];
  departments?: string[];
  zeroAttendanceProjects?: { id: string; name: string; departmentNames: string[] }[];
  brief?: { text: string; stats: Record<string, number> };
};

type TabName = 'attendance' | 'department' | 'project' | 'practice';
type ViewName = 'calendar' | 'list' | 'timeline' | 'week';
type PracticeDim = 'day' | 'person' | 'department' | 'project';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

const tab = ref<TabName>('attendance');
const view = ref<ViewName>('calendar');
const practiceDim = ref<PracticeDim>('day');
const month = ref(thisMonth());
const weekAnchor = ref(todayStr());
const personData = ref<PersonPayload | null>(null);
const entityData = ref<EntityPayload | null>(null);
const practiceData = ref<any>(null);
const loading = ref(false);
const selectedDate = ref('');
const personDayVisible = ref(false);
const entityDayVisible = ref(false);
const weekCellVisible = ref(false);
const weekCellTitle = ref('到岗明细');
const weekCellPeople = ref<Person[] | null>(null);

function thisMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function mondayOf(dateStr: string) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = (new Date(y, m - 1, d).getDay() + 6) % 7;
  const dt = new Date(y, m - 1, d - dow);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

const isCurrentMonth = computed(() => month.value === thisMonth());
const isCurrentWeek = computed(() => mondayOf(weekAnchor.value) === mondayOf(todayStr()));
const entityNoun = computed(() => (tab.value === 'department' ? '部门' : '项目'));
const projectBrief = computed(() => (tab.value === 'project' ? entityData.value?.brief?.text || '' : ''));
const projectWeek = computed(() => (tab.value === 'project' ? entityData.value?.week || null : null));
const projectWeekGroups = computed(() => {
  const rows = entityData.value?.projects || [];
  const map = new Map<string, ProjectRow[]>();
  for (const r of rows) {
    const dept = r.primaryDepartmentName || '未关联部门';
    const list = map.get(dept) || [];
    list.push(r);
    map.set(dept, list);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'zh'))
    .map(([dept, list]) => ({ dept, rows: list }));
});

const personActiveDays = computed(() => (personData.value?.days || []).filter((d) => d.count > 0));
const entityActiveDays = computed(() => (entityData.value?.days || []).filter((d) => d.count > 0));
const activeDayCount = computed(() =>
  tab.value === 'attendance' ? personActiveDays.value.length : entityActiveDays.value.length,
);

const selectedPersonDay = computed(
  () => personData.value?.days.find((d) => d.date === selectedDate.value) || null,
);
const selectedEntityDay = computed(
  () => entityData.value?.days.find((d) => d.date === selectedDate.value) || null,
);

function buildCalendarCells<T extends { date: string }>(days: T[]): (T | null)[] {
  if (!days.length) return [];
  const first = days[0].date;
  const [y, m, d] = first.split('-').map(Number);
  const dow = (new Date(y, m - 1, d).getDay() + 6) % 7;
  const cells: (T | null)[] = Array.from({ length: dow }, () => null);
  cells.push(...days);
  while (cells.length % 7) cells.push(null);
  return cells;
}

const personCalendarCells = computed(() => buildCalendarCells(personData.value?.days || []));
const entityCalendarCells = computed(() => buildCalendarCells(entityData.value?.days || []));

const practicePeopleRows = computed(() =>
  (practiceData.value?.people || []).map((p: any) => ({
    ...p,
    projectNames: (p.projects || []).map((x: any) => x.name).join('、'),
  })),
);
const practiceGroups = computed(() => {
  if (practiceDim.value === 'department') return practiceData.value?.departments || [];
  if (practiceDim.value === 'project') return practiceData.value?.projects || [];
  return [];
});

function namesPreview(day: PersonDay) {
  if (!day.people.length) return '';
  const names = day.people.map((p) => p.name);
  if (names.length <= 3) return names.join('、');
  return `${names.slice(0, 2).join('、')} 等${names.length}人`;
}

function peopleTip(day: PersonDay) {
  if (!day.people.length) return '无人到岗';
  return day.people.map((p) => `${p.name} ${p.hours}h`).join(' · ');
}

function entityNamesPreview(day: EntityDay) {
  if (!day.entities.length) return '';
  const names = day.entities.map((e) => e.name);
  if (names.length <= 3) return names.join('、');
  return `${names.slice(0, 2).join('、')} 等${names.length}${entityNoun.value}`;
}

function entityTip(day: EntityDay) {
  if (!day.entities.length) return '无到岗';
  return day.entities.map((e) => `${e.name} ${e.count}人/${e.totalHours}h`).join(' · ');
}

function openPersonDay(day: PersonDay) {
  selectedDate.value = day.date;
  personDayVisible.value = true;
}

function openEntityDay(day: EntityDay) {
  selectedDate.value = day.date;
  entityDayVisible.value = true;
}

function openProjectWeekCell(row: ProjectRow, date: string) {
  const cell = row.weekDays?.[date];
  if (!cell?.people?.length) return;
  weekCellTitle.value = `${date} · ${row.name}`;
  weekCellPeople.value = cell.people;
  weekCellVisible.value = true;
}

function shiftMonth(delta: number) {
  const [y, m] = month.value.split('-').map(Number);
  const dt = new Date(y, m - 1 + delta, 1);
  month.value = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
  load();
}

function goThisMonth() {
  month.value = thisMonth();
  load();
}

function shiftWeek(delta: number) {
  const [y, m, d] = weekAnchor.value.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta * 7);
  weekAnchor.value = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  month.value = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
  load();
}

function goThisWeek() {
  weekAnchor.value = todayStr();
  month.value = thisMonth();
  load();
}

function onWeekAnchorChange() {
  const [y, m] = weekAnchor.value.split('-');
  month.value = `${y}-${m}`;
  load();
}

function onViewChange() {
  if (view.value === 'week' && tab.value === 'project') {
    weekAnchor.value = todayStr();
  }
  load();
}

function onTabChange() {
  selectedDate.value = '';
  personDayVisible.value = false;
  entityDayVisible.value = false;
  weekCellVisible.value = false;
  if (tab.value !== 'project' && view.value === 'week') view.value = 'calendar';
  load();
}

async function copyBrief() {
  const text = projectBrief.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    ElMessage.success('简报已复制');
  } catch {
    ElMessage.error('复制失败，请手动选择文本');
  }
}

async function load() {
  loading.value = true;
  try {
    if (tab.value === 'practice') {
      practiceData.value = await mgmtApi.practicePlan();
      personData.value = null;
      entityData.value = null;
    } else if (tab.value === 'attendance') {
      personData.value = await mgmtApi.attendance(month.value);
      entityData.value = null;
      practiceData.value = null;
    } else if (tab.value === 'department') {
      entityData.value = await mgmtApi.attendanceByDepartment(month.value);
      personData.value = null;
      practiceData.value = null;
    } else {
      entityData.value = await mgmtApi.attendanceByProject(month.value, weekAnchor.value);
      personData.value = null;
      practiceData.value = null;
    }
  } catch {
    ElMessage.error(tab.value === 'practice' ? '实践计划加载失败' : '到岗数据加载失败');
    if (tab.value === 'practice') practiceData.value = null;
    else {
      personData.value = null;
      entityData.value = null;
    }
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<style scoped>
.mgmt-tabs :deep(.el-tabs__header) {
  margin-bottom: 12px;
}
.att-card {
  padding-bottom: 8px;
}
.att-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.att-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.att-month {
  width: 140px;
}
.att-summary {
  margin: 12px 0 14px;
  font-size: 13px;
  line-height: 1.5;
}
.att-summary b {
  color: #303133;
  font-weight: 600;
}
.att-hint {
  margin-left: 8px;
  opacity: 0.75;
}
.entity-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.cal {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 6px;
}
.cal-head {
  text-align: center;
  font-size: 12px;
  padding: 4px 0;
}
.cal-cell {
  min-height: 88px;
  border: 1px solid #e8eef6;
  border-radius: 10px;
  padding: 8px;
  background: #fff;
  cursor: pointer;
  transition: border-color 0.12s, box-shadow 0.12s;
}
.cal-cell.empty {
  background: #f7f9fc;
  border-color: transparent;
  cursor: default;
}
.cal-cell.active {
  border-color: #b7d0f5;
  background: #f5f9ff;
}
.cal-cell.today {
  box-shadow: inset 0 0 0 1px #1b4fa8;
}
.cal-cell.selected {
  border-color: #1b4fa8;
}
.cal-cell:not(.empty):hover {
  border-color: #9dbdf0;
}
.cal-day {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
}
.cal-count {
  margin-top: 4px;
  font-size: 16px;
  font-weight: 700;
  color: #1b4fa8;
}
.cal-count.zero {
  font-size: 13px;
  font-weight: 500;
  color: #c0c4cc;
}
.cal-names {
  margin-top: 6px;
  font-size: 12px;
  color: #606266;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.list-names {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.name-tag {
  cursor: pointer;
}
.is-today {
  color: #1b4fa8;
  font-weight: 600;
}
.today-tag {
  margin-left: 6px;
}
.tl {
  display: flex;
  flex-direction: column;
  gap: 0;
}
.tl-item {
  display: flex;
  gap: 12px;
  cursor: pointer;
}
.tl-rail {
  width: 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.tl-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #1b4fa8;
  margin-top: 6px;
  flex: 0 0 auto;
}
.tl-dot.today {
  box-shadow: 0 0 0 3px rgba(27, 79, 168, 0.2);
}
.tl-line {
  flex: 1;
  width: 2px;
  background: #e4eaf2;
  margin: 4px 0 0;
}
.tl-item:last-child .tl-line {
  display: none;
}
.tl-body {
  flex: 1;
  min-width: 0;
  padding: 0 0 18px;
}
.tl-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.tl-people {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tl-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #eef4ff;
  color: #1b4fa8;
  font-size: 12px;
}
.tl-chip i {
  font-style: normal;
  color: #6b849f;
}
.empty {
  padding: 24px 0;
  text-align: center;
}
.day-meta {
  margin-bottom: 12px;
}
.entity-block {
  margin-bottom: 18px;
}
.entity-block-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 8px;
}
.name-link {
  color: #1b4fa8;
  cursor: pointer;
}
.name-link:hover {
  text-decoration: underline;
}
.brief-box {
  margin: 0 0 14px;
  border: 1px solid #e8eef6;
  border-radius: 10px;
  background: #f7faff;
  padding: 12px 14px;
}
.brief-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.brief-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  color: #303133;
  max-height: 220px;
  overflow: auto;
}
.week-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.week-group-title {
  font-weight: 600;
  font-size: 13px;
  margin-bottom: 6px;
  color: #1b4fa8;
}
.week-date-h {
  font-size: 11px;
  font-weight: 400;
}
.week-cell-btn {
  border: 0;
  background: #eef4ff;
  color: #1b4fa8;
  border-radius: 6px;
  padding: 2px 6px;
  font-size: 12px;
  cursor: pointer;
}
.week-cell-btn:hover {
  background: #dce8ff;
}
.zero-row {
  color: #909399;
}
.zero-tag {
  margin-left: 6px;
}
.pp-days {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 10px;
}
.pp-day {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  padding: 10px 12px;
  background: #fff;
}
.pp-day.today {
  border-color: var(--el-color-success);
  box-shadow: 0 0 0 1px var(--el-color-success-light-7);
}
.pp-day-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.pp-people {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pp-person {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  font-size: 13px;
  padding: 6px 8px;
  border-radius: 6px;
  background: #f5f7fa;
}
.pp-groups {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.pp-group {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  padding: 10px 12px;
}
.pp-group-head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: baseline;
  margin-bottom: 8px;
}
.pp-group-days {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 6px;
}
.pp-mini-day {
  border-radius: 6px;
  background: #f5f7fa;
  padding: 6px;
  min-height: 64px;
  font-size: 12px;
}
.pp-mini-day.today {
  background: #f0f9eb;
}
.pp-mini-day.empty {
  color: #c0c4cc;
}
.pp-mini-lab {
  font-weight: 600;
  margin-bottom: 4px;
}
.pp-mini-today {
  margin-left: 4px;
  color: var(--el-color-success);
  font-weight: 500;
}
.pp-mini-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
@media (max-width: 900px) {
  .pp-group-days {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
