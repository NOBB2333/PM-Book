<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import MentionText from '@/components/MentionText.vue';
import MentionEditor from '@/components/MentionEditor.vue';
import RecurringTaskModal from '@/components/RecurringTaskModal.vue';
import RecurringOccurrenceInput from '@/components/RecurringOccurrenceInput.vue';
import { Bell, CalendarClock, ChevronLeft, ChevronRight, Flag, Mic, Trash2 } from 'lucide-vue-next';
import { usePmBookStore } from '@/stores/pmbook';
import { formatLocalDate, parseLocalDate } from '@core/week';
import { isEffectiveActivity, isPlannedWorklog, resolveDisplayProgress, type DisplayProgressSummary } from '@core/itemActivity';
import { isValidCalendarDate, meetingCalendarOccurrences, meetingOccurrences, resolveMeetingWorklog } from '@core/meetingSchedule';
import { getRecurringTaskOccurrences } from '@core/recurringTasks';
import { findContractAndModule, flattenHierarchyTree } from '@core/hierarchyRollup';
import { displayMentionText } from '@/utils/mentions';
import type { ActivityEntry, Meeting, WorkItem, Worklog } from '@/types/pmbook';

type CalendarMode = 'day' | 'week' | 'month' | 'year';

interface CalendarSpanEvent {
  id: string;
  kind: 'holiday' | 'workday' | 'item' | 'recurring' | 'due' | 'followup' | 'milestone' | 'meeting' | 'worklog';
  title: string;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD (inclusive)
  color?: string;
  targetType?: 'item' | 'meeting' | 'milestone' | 'worklog';
  targetId?: string;
  occurrenceDate?: string;
  cancelled?: boolean;
  priority: number;  // lower = placed higher in week lanes
}

interface PlacedTrackBar {
  event: CalendarSpanEvent;
  startCol: number;  // 1..7
  span: number;      // 1..7
  lane: number;      // 1..N
  contLeft: boolean;
  contRight: boolean;
}

interface WeekRow {
  key: string;
  days: Array<{
    date: string;
    dayNum: number;
    monthNum: number;
    inMonth: boolean;
    isWeekend: boolean;
    isToday: boolean;
    hours: number;
    overflowCount: number;
  }>;
  visibleBars: PlacedTrackBar[];
  laneCount: number;
}

const MODE_TABS: Array<{ key: CalendarMode; label: string }> = [
  { key: 'day', label: '日' },
  { key: 'week', label: '周' },
  { key: 'month', label: '月' },
  { key: 'year', label: '年' },
];

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const MAX_VISIBLE_LANES = 4;

const store = usePmBookStore();
const today = computed(() => store.currentDate);

const mode = ref<CalendarMode>('month');
const anchorDate = ref<string>(store.currentDate);
const selectedDate = ref<string>(store.currentDate);
const personFilter = ref<string>('U-ME');
const includeInactiveOrExternal = ref<boolean>(false);
const projectFilter = ref<string>(store.scopedProject?.id ?? '');
const showItems = ref<boolean>(true);
const showRecurringModal = ref(false);

// Quick daily log composer
const quickProjectId = ref<string>(store.scopedProject?.id ?? '');
const quickItemId = ref<string>('');
const quickMeetingId = ref<string>('');
const quickRecurringOccurrenceDate = ref('');
const quickHours = ref<string | number>('');
const quickNote = ref<string>('');

const createKind = ref<'meeting' | '需求' | '任务' | ''>('');
const createTitle = ref('');
const createProjectId = ref('');
const createParentId = ref('');
const createModuleId = ref('');
const createEndDate = ref('');
const createDueDate = ref('');
const createFrequency = ref<'' | 'daily' | 'weekly' | 'monthly'>('');
const createUntil = ref('');
const createTime = ref('');
const createSummary = ref('');
const createParents = computed(() => store.workItems.filter((item) => item.type === '需求' && (!createProjectId.value || item.projectId === createProjectId.value || item.relatedProjectIds.includes(createProjectId.value))));
const createModules = computed(() => store.contracts.filter((contract) => !createProjectId.value || contract.projectId === createProjectId.value).flatMap((contract) =>
  flattenHierarchyTree(contract.modules ?? [], (module) => module.name).map(({ node, depth }) => ({ id: node.id, label: `${contract.name} · ${'—'.repeat(depth)}${node.name}` }))));
watch(createProjectId, () => {
  if (!createParents.value.some((item) => item.id === createParentId.value)) createParentId.value = '';
  if (!createModules.value.some((module) => module.id === createModuleId.value)) createModuleId.value = '';
});
function startCreate(kind: 'meeting' | '需求' | '任务'): void {
  createKind.value = kind;
  createTitle.value = '';
  createProjectId.value = projectFilter.value === 'COMMON' ? '' : projectFilter.value;
  createParentId.value = '';
  createModuleId.value = '';
  createEndDate.value = selectedDate.value;
  createDueDate.value = '';
  createFrequency.value = '';
  createUntil.value = '';
  createTime.value = '';
  createSummary.value = '';
}
function submitCreate(): void {
  if (!createTitle.value.trim()) return;
  if (createKind.value === 'meeting') {
    const created = store.createMeeting({ projectId: createProjectId.value, title: createTitle.value, date: createTime.value ? `${selectedDate.value} ${createTime.value}` : selectedDate.value, summary: createSummary.value,
      ...(createFrequency.value ? { recurrence: { frequency: createFrequency.value, ...(createUntil.value ? { until: createUntil.value } : {}) } } : {}) });
    if (!created) return;
  } else if (createKind.value === '需求' || createKind.value === '任务') {
    const contract = createModuleId.value ? findContractAndModule(store.contracts, undefined, createModuleId.value).contract : null;
    const created = store.createWorkItem({ title: createTitle.value, type: createKind.value, projectId: createProjectId.value,
      parentId: createParentId.value || null, contractId: contract?.id, contractModuleId: createModuleId.value || undefined,
      dueDate: createDueDate.value || undefined, startDate: selectedDate.value, endDate: createEndDate.value,
      summary: createSummary.value, openInInspector: false });
    if (!created) return;
  } else return;
  createKind.value = '';
  createTitle.value = '';
  createSummary.value = '';
}

const selectablePeople = computed(() =>
  includeInactiveOrExternal.value ? store.people.filter((person) => !person.temporary) : store.internalActivePeople
);

const visiblePersonIds = computed<Set<string>>(
  () => new Set(selectablePeople.value.map((p) => p.id))
);

watch(
  selectablePeople,
  (list) => {
    if (personFilter.value !== 'ALL' && !list.some((p) => p.id === personFilter.value)) {
      personFilter.value = list.some((p) => p.id === 'U-ME') ? 'U-ME' : 'ALL';
    }
  },
  { deep: true }
);

watch(
  () => store.scopedProject?.id,
  (pid) => {
    projectFilter.value = pid ?? '';
    quickProjectId.value = pid ?? '';
  }
);

function isYmd(val: string | undefined): val is string {
  return Boolean(val && /^\d{4}-\d{2}-\d{2}$/.test(val.slice(0, 10)));
}

function addDays(ymd: string, delta: number): string {
  const dt = parseLocalDate(ymd) ?? new Date();
  return formatLocalDate(new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + delta));
}

function addMonths(ymd: string, delta: number): string {
  const dt = parseLocalDate(ymd) ?? new Date();
  const nextFirst = new Date(dt.getFullYear(), dt.getMonth() + delta, 1);
  const lastDay = new Date(nextFirst.getFullYear(), nextFirst.getMonth() + 1, 0).getDate();
  return formatLocalDate(new Date(nextFirst.getFullYear(), nextFirst.getMonth(), Math.min(dt.getDate(), lastDay)));
}

function mondayOfWeek(ymd: string): string {
  const dt = parseLocalDate(ymd) ?? new Date();
  const diff = (dt.getDay() + 6) % 7;
  return formatLocalDate(new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() - diff));
}

function diffDays(a: string, b: string): number {
  const da = parseLocalDate(a);
  const db = parseLocalDate(b);
  if (!da || !db) return 0;
  return Math.round((db.getTime() - da.getTime()) / 86400000);
}

function matchesProject(pid: string, related: string[] = []): boolean {
  if (!projectFilter.value) return true;
  if (projectFilter.value === 'COMMON') return !pid;
  return pid === projectFilter.value || related.includes(projectFilter.value);
}

function matchesPersonForItem(w: WorkItem): boolean {
  if (personFilter.value === 'ALL') {
    if (includeInactiveOrExternal.value) return true;
    if (!w.ownerId || visiblePersonIds.value.has(w.ownerId)) return true;
    return (
      Boolean(w.participantIds?.some((uid) => visiblePersonIds.value.has(uid))) ||
      Boolean(w.assignments?.some((a) => visiblePersonIds.value.has(a.personId) && a.status !== '已完成')) ||
      w.actions.some((action) => visiblePersonIds.value.has(action.ownerId) && !action.done)
    );
  }
  return (
    w.ownerId === personFilter.value ||
    Boolean(w.participantIds?.includes(personFilter.value)) ||
    Boolean(w.assignments?.some((a) => a.personId === personFilter.value)) ||
    w.actions.some((action) => action.ownerId === personFilter.value && !action.done)
  );
}

function hasScheduledSpan(w: WorkItem): boolean {
  return isYmd(w.startDate) && isYmd(w.endDate) && w.startDate.slice(0, 10) <= w.endDate.slice(0, 10);
}

// Navigation
function stepRange(dir: -1 | 1): void {
  if (mode.value === 'day') {
    anchorDate.value = addDays(anchorDate.value, dir);
    selectedDate.value = anchorDate.value;
  } else if (mode.value === 'week') {
    anchorDate.value = addDays(anchorDate.value, dir * 7);
    selectedDate.value = anchorDate.value;
  } else if (mode.value === 'month') {
    anchorDate.value = addMonths(anchorDate.value, dir);
  } else {
    const dt = parseLocalDate(anchorDate.value) ?? new Date();
    anchorDate.value = formatLocalDate(new Date(dt.getFullYear() + dir, dt.getMonth(), 1));
  }
}

function jumpToday(): void {
  anchorDate.value = today.value;
  selectedDate.value = today.value;
}

const headerTitle = computed<{ main: string; sub: string }>(() => {
  const dt = parseLocalDate(anchorDate.value) ?? new Date();
  const y = dt.getFullYear();
  const m = dt.getMonth() + 1;
  if (mode.value === 'year') return { main: `${y} 年`, sub: '全年概览' };
  if (mode.value === 'day') {
    const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dt.getDay()];
    return { main: `${y}年${m}月${dt.getDate()}日`, sub: wd };
  }
  if (mode.value === 'week') {
    const mon = mondayOfWeek(anchorDate.value);
    const sun = addDays(mon, 6);
    return { main: `${y}年${m}月`, sub: `${mon.slice(5)} ~ ${sun.slice(5)}` };
  }
  return { main: `${m}月`, sub: `${y}年` };
});

// Merge consecutive holiday / makeup-workday dates into continuous multi-day bars (like Apple Calendar)
const holidaySpanEvents = computed<CalendarSpanEvent[]>(() => {
  const entries = Object.entries(store.workspaceConfig.holidays)
    .filter(([d]) => isYmd(d))
    .sort(([a], [b]) => a.localeCompare(b));

  const merged: CalendarSpanEvent[] = [];
  for (const [date, rule] of entries) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.kind === rule.type &&
      prev.title === rule.label &&
      diffDays(prev.endDate, date) === 1
    ) {
      prev.endDate = date;
    } else {
      merged.push({
        id: `HOL-${date}`,
        kind: rule.type,
        title: rule.label,
        startDate: date,
        endDate: date,
        priority: 0,
      });
    }
  }
  return merged;
});

// Compute filtered daily worklogs map (exclude archived/external people in default ALL view)
const filteredWorklogs = computed<Worklog[]>(() =>
  store.worklogs.filter((wl) => {
    if (personFilter.value === 'ALL') {
      if (!includeInactiveOrExternal.value && wl.personId && !visiblePersonIds.value.has(wl.personId)) {
        return false;
      }
    } else if (wl.personId !== personFilter.value) {
      return false;
    }
    return matchesProject(wl.projectId);
  })
);

const hoursByDate = computed<Record<string, number>>(() => {
  const map: Record<string, number> = {};
  for (const wl of filteredWorklogs.value) {
    const d = (wl.date ?? '').slice(0, 10);
    if (!isValidCalendarDate(d)) continue;
    if (!isPlannedWorklog(wl)) map[d] = (map[d] || 0) + (wl.hours ?? 0);
  }
  return map;
});

// Scheduled WorkItems (explicit startDate <= endDate only)
const scheduledItems = computed<WorkItem[]>(() =>
  store.workItems.filter((w) => {
    if (w.recurrence) return false;
    if (w.status === '已终止') return false;
    if (!matchesProject(w.projectId, w.relatedProjectIds)) return false;
    if (!matchesPersonForItem(w)) return false;
    return hasScheduledSpan(w);
  })
);

interface CalendarRecurringTask { item: WorkItem; date: string }
function recurringTaskEntries(from: string, to: string, onlyOnGrid = false): CalendarRecurringTask[] {
  return store.workItems.flatMap((item) => {
    if (!item.recurrence || (onlyOnGrid && !item.recurrence.showOnCalendar)) return [];
    if (!matchesProject(item.projectId, item.relatedProjectIds) || !matchesPersonForItem(item)) return [];
    return getRecurringTaskOccurrences(item.recurrence, from, to).map((date) => ({ item, date }));
  }).sort((a, b) => a.date.localeCompare(b.date) || a.item.title.localeCompare(b.item.title));
}
const recurringWeekStart = computed(() => mondayOfWeek(selectedDate.value));
const recurringWeekEnd = computed(() => addDays(recurringWeekStart.value, 6));
const recurringWeekEntries = computed(() => recurringTaskEntries(recurringWeekStart.value, recurringWeekEnd.value));
const calendarRecurringEntries = computed(() => {
  const dt = parseLocalDate(anchorDate.value) ?? new Date();
  if (mode.value === 'day') return recurringTaskEntries(anchorDate.value, anchorDate.value, true);
  if (mode.value === 'week') {
    const start = mondayOfWeek(anchorDate.value);
    return recurringTaskEntries(start, addDays(start, 6), true);
  }
  if (mode.value === 'year') return recurringTaskEntries(`${dt.getFullYear()}-01-01`, `${dt.getFullYear()}-12-31`, true);
  const first = formatLocalDate(new Date(dt.getFullYear(), dt.getMonth(), 1));
  const last = formatLocalDate(new Date(dt.getFullYear(), dt.getMonth() + 1, 0));
  return recurringTaskEntries(mondayOfWeek(first), addDays(mondayOfWeek(last), 6), true);
});
const calendarRecurringDates = computed(() => new Set(calendarRecurringEntries.value.map((entry) => entry.date)));

interface CalendarMeeting { meeting: Meeting; date: string; occurrenceDate?: string; cancelled?: boolean }
function meetingEntries(from: string, to: string): CalendarMeeting[] {
  const materialized = new Set(store.meetings.filter((meeting) => meeting.seriesId && meeting.occurrenceDate)
    .map((meeting) => `${meeting.seriesId}|${meeting.occurrenceDate}`));
  const entries: CalendarMeeting[] = [];
  for (const meeting of store.meetings) {
    if (meeting.cancelledSeries) continue;
    if (!matchesProject(meeting.projectId, meeting.relatedProjectIds ?? [])) continue;
    if (personFilter.value === 'ALL'
      ? !includeInactiveOrExternal.value && meeting.attendees.length > 0 && !meeting.attendees.some((id) => visiblePersonIds.value.has(id))
      : !meeting.attendees.includes(personFilter.value)) continue;
    if (meeting.recurrence) {
      for (const occurrence of meetingCalendarOccurrences(meeting, from, to)) {
        if (!materialized.has(`${meeting.id}|${occurrence.key}`)) entries.push({ meeting, date: occurrence.date, occurrenceDate: occurrence.key, cancelled: occurrence.cancelled });
      }
    } else {
      const date = meeting.date.slice(0, 10);
      if (isYmd(date) && date >= from && date <= to) entries.push({ meeting, date, cancelled: Boolean(meeting.cancelledOccurrence) });
    }
  }
  return entries;
}
const calendarMeetings = computed(() => {
  const dt = parseLocalDate(anchorDate.value) ?? new Date();
  if (mode.value === 'day') return meetingEntries(anchorDate.value, anchorDate.value);
  if (mode.value === 'week') {
    const start = mondayOfWeek(anchorDate.value);
    return meetingEntries(start, addDays(start, 6));
  }
  if (mode.value === 'year') return meetingEntries(`${dt.getFullYear()}-01-01`, `${dt.getFullYear()}-12-31`);
  const first = formatLocalDate(new Date(dt.getFullYear(), dt.getMonth(), 1));
  const last = formatLocalDate(new Date(dt.getFullYear(), dt.getMonth() + 1, 0));
  return meetingEntries(mondayOfWeek(first), addDays(mondayOfWeek(last), 6));
});
const calendarMeetingDates = computed(() => new Set(calendarMeetings.value.filter((entry) => !entry.cancelled).map((entry) => entry.date)));
const calendarCancelledMeetingDates = computed(() => new Set(calendarMeetings.value.filter((entry) => entry.cancelled).map((entry) => entry.date)));

// Build calendar events for holidays, scheduled items, due dates, follow-ups, milestones, meetings, and worklogs.
const allSpanEvents = computed<CalendarSpanEvent[]>(() => {
  const list: CalendarSpanEvent[] = [...holidaySpanEvents.value];

  // 1. Multi-day WorkItem spans (ONLY for items with explicit startDate && endDate, never guessed or truncated)
  if (showItems.value) {
    for (const w of scheduledItems.value) {
      const start = w.startDate!.slice(0, 10);
      const end = w.endDate!.slice(0, 10);
      const proj = store.getProject(w.projectId);
      const spanDays = diffDays(start, end) + 1;
      list.push({
        id: `WI-${w.id}`,
        kind: 'item',
        title: `${w.title}${spanDays > 1 ? ` (${spanDays}天)` : ''}`,
        startDate: start,
        endDate: end,
        color: proj?.color,
        targetType: 'item',
        targetId: w.id,
        priority: spanDays > 1 ? 1 : 3,
      });
    }
  }

  // 1b. Single-day due dates for active items without a scheduled date range.
  for (const w of store.workItems) {
    if (w.recurrence) continue;
    if (w.status === '已终止' || w.status === '已完成') continue;
    if (!matchesProject(w.projectId, w.relatedProjectIds)) continue;
    if (!matchesPersonForItem(w)) continue;
    if (!isYmd(w.dueDate)) continue;
    if (hasScheduledSpan(w)) continue;
    const d = w.dueDate.slice(0, 10);
    list.push({
      id: `DUE-${w.id}-${d}`,
      kind: 'due',
      title: `截止 · ${w.title}`,
      startDate: d,
      endDate: d,
      targetType: 'item',
      targetId: w.id,
      priority: 2,
    });
  }

  // 2. Follow-up reminders (single-day bar on nextFollowUpAt, never treated as item end date)
  for (const w of store.workItems) {
    if (w.recurrence) continue;
    if (w.status === '已终止' || w.status === '已完成') continue;
    if (!matchesProject(w.projectId, w.relatedProjectIds)) continue;
    if (!matchesPersonForItem(w)) continue;
    if (!isYmd(w.nextFollowUpAt)) continue;
    const d = w.nextFollowUpAt.slice(0, 10);
    const actionText = w.nextAction?.trim() ? displayMentionText(w.nextAction.trim(), store.people) : '';
    list.push({
      id: `FU-${w.id}-${d}`,
      kind: 'followup',
      title: actionText ? `跟进 · ${w.title}：${actionText}` : `跟进 · ${w.title}`,
      startDate: d,
      endDate: d,
      targetType: 'item',
      targetId: w.id,
      priority: 3,
    });
  }

  for (const { item, date } of calendarRecurringEntries.value) {
    const proj = store.getProject(item.projectId);
    list.push({
      id: `REC-${item.id}-${date}`, kind: 'recurring', title: `周期 · ${item.title}`,
      startDate: date, endDate: date, color: proj?.color, targetType: 'item', targetId: item.id, priority: 3,
    });
  }

  // 3. Milestones
  for (const ms of store.milestones) {
    if (!isYmd(ms.targetDate)) continue;
    if (!matchesProject(ms.projectId)) continue;
    if (
      personFilter.value === 'ALL'
        ? !includeInactiveOrExternal.value && ms.ownerId && !visiblePersonIds.value.has(ms.ownerId)
        : ms.ownerId !== personFilter.value
    ) {
      continue;
    }
    const d = ms.targetDate.slice(0, 10);
    list.push({
      id: `MS-${ms.id}`,
      kind: 'milestone',
      title: `里程碑 · ${ms.title}`,
      startDate: d,
      endDate: d,
      targetType: 'milestone',
      targetId: ms.id,
      priority: 2,
    });
  }

  // 4. Meetings (materialized occurrences replace their generated instance)
  for (const { meeting: m, date: d, occurrenceDate, cancelled } of calendarMeetings.value) {
    list.push({
      id: `MTG-${m.id}-${occurrenceDate || d}`,
      kind: 'meeting',
      title: `${cancelled ? '已取消 · ' : '会议 · '}${m.title}`,
      startDate: d,
      endDate: d,
      targetType: 'meeting',
      targetId: m.id,
      occurrenceDate,
      cancelled,
      priority: 4,
    });
  }

  // 5. Daily Worklog summary bars (exact wl.date where work was logged)
  const logsByDay = new Map<string, Worklog[]>();
  for (const wl of filteredWorklogs.value) {
    const d = (wl.date ?? '').slice(0, 10);
    if (!isValidCalendarDate(d)) continue;
    const arr = logsByDay.get(d) ?? [];
    arr.push(wl);
    logsByDay.set(d, arr);
  }
  for (const [d, logs] of logsByDay.entries()) {
    const hrs = logs.filter((log) => !isPlannedWorklog(log)).reduce((s, l) => s + (l.hours ?? 0), 0);
    const planned = logs.filter(isPlannedWorklog).reduce((s, l) => s + (l.hours ?? 0), 0);
    const first = logs[0];
    const firstProj = first.projectId ? store.getProject(first.projectId)?.name : '日常';
    const label = hrs > 0
      ? `实际 ${hrs.toFixed(1)}h${planned ? ` · 计划 ${planned.toFixed(1)}h` : ''} · ${firstProj}`
      : planned ? `计划 ${planned.toFixed(1)}h · ${firstProj}` : `待补工时 · ${logs.length}条记录`;
    list.push({
      id: `WL-DAY-${d}`,
      kind: 'worklog',
      title: label,
      startDate: d,
      endDate: d,
      targetType: 'worklog',
      targetId: d,
      priority: 5,
    });
  }

  return list;
});

// Pack events into non-overlapping horizontal lanes for a 7-day week starting on `weekStart` (Monday)
function buildWeekRow(weekStart: string, activeMonthIdx: number | null): WeekRow {
  const weekEnd = addDays(weekStart, 6);
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(weekStart, i);
    const dt = parseLocalDate(date) ?? new Date();
    return {
      date,
      dayNum: dt.getDate(),
      monthNum: dt.getMonth() + 1,
      inMonth: activeMonthIdx === null ? true : dt.getMonth() === activeMonthIdx,
      isWeekend: i >= 5,
      isToday: date === today.value,
      hours: hoursByDate.value[date] ?? 0,
      overflowCount: 0,
    };
  });

  // Filter events intersecting [weekStart, weekEnd]
  const intersecting = allSpanEvents.value
    .filter((ev) => ev.startDate <= weekEnd && ev.endDate >= weekStart)
    .map((ev) => {
      const clampedStart = ev.startDate < weekStart ? weekStart : ev.startDate;
      const clampedEnd = ev.endDate > weekEnd ? weekEnd : ev.endDate;
      const startCol = diffDays(weekStart, clampedStart) + 1;
      const endCol = diffDays(weekStart, clampedEnd) + 1;
      return {
        ev,
        startCol,
        endCol,
        span: endCol - startCol + 1,
        contLeft: ev.startDate < weekStart,
        contRight: ev.endDate > weekEnd,
      };
    })
    .sort((a, b) => {
      if (a.ev.priority !== b.ev.priority) return a.ev.priority - b.ev.priority;
      if (a.startCol !== b.startCol) return a.startCol - b.startCol;
      return b.span - a.span;
    });

  // Greedy interval lane packing
  const laneOccupied: boolean[][] = [];
  const placed: PlacedTrackBar[] = [];

  for (const item of intersecting) {
    let laneIdx = 0;
    while (true) {
      if (!laneOccupied[laneIdx]) laneOccupied[laneIdx] = new Array<boolean>(7).fill(false);
      let free = true;
      for (let c = item.startCol - 1; c < item.endCol; c += 1) {
        if (laneOccupied[laneIdx][c]) {
          free = false;
          break;
        }
      }
      if (free) {
        for (let c = item.startCol - 1; c < item.endCol; c += 1) {
          laneOccupied[laneIdx][c] = true;
        }
        break;
      }
      laneIdx += 1;
    }

    if (laneIdx < MAX_VISIBLE_LANES) {
      placed.push({
        event: item.ev,
        startCol: item.startCol,
        span: item.span,
        lane: laneIdx + 1,
        contLeft: item.contLeft,
        contRight: item.contRight,
      });
    } else {
      for (let c = item.startCol - 1; c < item.endCol; c += 1) {
        days[c].overflowCount += 1;
      }
    }
  }

  return {
    key: weekStart,
    days,
    visibleBars: placed,
    laneCount: Math.min(laneOccupied.length, MAX_VISIBLE_LANES),
  };
}

// Month grid (5 or 6 week rows)
const monthWeeks = computed<WeekRow[]>(() => {
  const dt = parseLocalDate(anchorDate.value) ?? new Date();
  const y = dt.getFullYear();
  const m = dt.getMonth();
  const firstOfMonth = formatLocalDate(new Date(y, m, 1));
  const lastOfMonth = formatLocalDate(new Date(y, m + 1, 0));
  const startMon = mondayOfWeek(firstOfMonth);
  const rows: WeekRow[] = [];
  let cursor = startMon;
  for (let w = 0; w < 6; w += 1) {
    if (w > 0 && cursor > lastOfMonth) break;
    rows.push(buildWeekRow(cursor, m));
    cursor = addDays(cursor, 7);
  }
  return rows;
});

// Active week row for Week View
const currentWeekRow = computed<WeekRow>(() => buildWeekRow(mondayOfWeek(anchorDate.value), null));

// Year View 12 mini-months
const yearMonths = computed(() => {
  const dt = parseLocalDate(anchorDate.value) ?? new Date();
  const y = dt.getFullYear();
  return Array.from({ length: 12 }, (_, mIdx) => {
    const first = new Date(y, mIdx, 1);
    const offset = (first.getDay() + 6) % 7;
    const totalDays = new Date(y, mIdx + 1, 0).getDate();
    const cells: Array<{ date: string; day: number; hours: number; isToday: boolean } | null> = [];
    for (let i = 0; i < offset; i += 1) cells.push(null);
    for (let d = 1; d <= totalDays; d += 1) {
      const ymd = formatLocalDate(new Date(y, mIdx, d));
      cells.push({ date: ymd, day: d, hours: hoursByDate.value[ymd] ?? 0, isToday: ymd === today.value });
    }
    return { month: mIdx + 1, cells };
  });
});

// Selected day detail records
const selectedDayWorklogs = computed(() =>
  filteredWorklogs.value.filter((wl) => (wl.date ?? '').slice(0, 10) === selectedDate.value)
);
const selectedDayItems = computed(() => {
  const d = selectedDate.value;
  return scheduledItems.value
    .filter((w) => {
      const start = w.startDate!.slice(0, 10);
      const end = w.endDate!.slice(0, 10);
      return start <= d && end >= d;
    })
    .map((item) => ({
      item,
      startDate: item.startDate!.slice(0, 10),
      endDate: item.endDate!.slice(0, 10),
    }));
});
const selectedDayDueItems = computed<WorkItem[]>(() => {
  const d = selectedDate.value;
  return store.workItems.filter(
    (w) =>
      !w.recurrence &&
      w.status !== '已终止' &&
      w.status !== '已完成' &&
      matchesProject(w.projectId, w.relatedProjectIds) &&
      matchesPersonForItem(w) &&
      isYmd(w.dueDate) &&
      w.dueDate.slice(0, 10) === d
  );
});
const selectedDayFollowups = computed<WorkItem[]>(() => {
  const d = selectedDate.value;
  return store.workItems.filter(
    (w) =>
      !w.recurrence &&
      w.status !== '已终止' &&
      w.status !== '已完成' &&
      matchesProject(w.projectId, w.relatedProjectIds) &&
      matchesPersonForItem(w) &&
      isYmd(w.nextFollowUpAt) &&
      w.nextFollowUpAt.slice(0, 10) === d
  );
});
const selectedDayMeetings = computed(() => meetingEntries(selectedDate.value, selectedDate.value));
const selectedDayMilestones = computed(() =>
  store.milestones.filter(
    (ms) =>
      ms.targetDate.slice(0, 10) === selectedDate.value &&
      matchesProject(ms.projectId) &&
      (personFilter.value === 'ALL'
        ? includeInactiveOrExternal.value || !ms.ownerId || visiblePersonIds.value.has(ms.ownerId)
        : ms.ownerId === personFilter.value)
  )
);
interface SelectedDayActivityEntry {
  item: WorkItem;
  activity: ActivityEntry;
}

const visiblePersonNames = computed<Set<string>>(
  () => new Set(selectablePeople.value.map((p) => p.name).filter(Boolean))
);

const worklogById = computed<Map<string, Worklog>>(
  () => new Map(store.worklogs.map((wl) => [wl.id, wl]))
);

const selectedDayActivities = computed<SelectedDayActivityEntry[]>(() => {
  const d = selectedDate.value;
  const targetPersonId = personFilter.value;
  const targetPersonName = targetPersonId !== 'ALL'
    ? (store.people.find((p) => p.id === targetPersonId)?.name ?? '')
    : '';
  const worklogsMap = worklogById.value;
  const out: SelectedDayActivityEntry[] = [];

  for (const w of store.workItems) {
    if (!matchesProject(w.projectId, w.relatedProjectIds)) continue;
    const itemMatchesPerson = matchesPersonForItem(w);
    for (const act of w.activities ?? []) {
      if (!act || act.worklogId) continue;
      if (act.kind !== 'progress' && act.kind !== 'meeting') continue;
      if (act.date?.slice(0, 10) !== d) continue;
      if (!isEffectiveActivity(act, today.value, worklogsMap)) continue;

      if (targetPersonId !== 'ALL') {
        const actMatchesTarget =
          itemMatchesPerson ||
          Boolean(targetPersonName && act.actor === targetPersonName) ||
          Boolean(act.mentions?.includes(targetPersonId));
        if (!actMatchesTarget) continue;
      } else if (!includeInactiveOrExternal.value) {
        const actMatchesVisible =
          itemMatchesPerson ||
          Boolean(act.actor && visiblePersonNames.value.has(act.actor)) ||
          Boolean(act.mentions?.some((uid) => visiblePersonIds.value.has(uid)));
        if (!actMatchesVisible) continue;
      }

      out.push({ item: w, activity: act });
    }
  }
  return out;
});

const latestActivityByItemId = computed(() => {
  const map = new Map<string, DisplayProgressSummary | null>();
  const resolveFor = (item: WorkItem) => {
    if (map.has(item.id)) return;
    const latest = store.getItemLatestEffectiveActivity(item, today.value);
    map.set(item.id, resolveDisplayProgress(latest, { allowStatusFallback: !item.summary }));
  };
  for (const entry of selectedDayItems.value) resolveFor(entry.item);
  for (const w of selectedDayDueItems.value) resolveFor(w);
  for (const w of selectedDayFollowups.value) resolveFor(w);
  return map;
});

const selectedDayHours = computed(() =>
  selectedDayWorklogs.value.filter((wl) => !isPlannedWorklog(wl)).reduce((s, wl) => s + (wl.hours ?? 0), 0)
);
const selectedDayPlannedHours = computed(() => selectedDayWorklogs.value.filter(isPlannedWorklog).reduce((sum, log) => sum + (log.hours ?? 0), 0));
const selectedDayHoliday = computed(() => store.getHolidayRule(selectedDate.value));
const selectedDayHasRecurring = computed(() => recurringWeekEntries.value.some((entry) => entry.date === selectedDate.value));
const selectedDayEmpty = computed(
  () =>
    selectedDayItems.value.length === 0 &&
    selectedDayDueItems.value.length === 0 &&
    selectedDayFollowups.value.length === 0 &&
    selectedDayMilestones.value.length === 0 &&
    selectedDayMeetings.value.length === 0 &&
    selectedDayActivities.value.length === 0 &&
    selectedDayWorklogs.value.length === 0
);

const quickSelectableItems = computed<WorkItem[]>(() => {
  if (!quickProjectId.value) return store.workItems;
  return store.workItems.filter(
    (w) => w.projectId === quickProjectId.value || w.relatedProjectIds.includes(quickProjectId.value)
  );
});

const quickActiveSelectableItems = computed<WorkItem[]>(() =>
  quickSelectableItems.value.filter((w) => Boolean(w.recurrence) || (w.status !== '已完成' && w.status !== '已终止'))
);

const quickClosedSelectableItems = computed<WorkItem[]>(() =>
  quickSelectableItems.value.filter((w) => !w.recurrence && (w.status === '已完成' || w.status === '已终止'))
);

watch(quickProjectId, () => {
  if (quickItemId.value && !quickSelectableItems.value.some((w) => w.id === quickItemId.value)) {
    quickItemId.value = '';
  }
  if (quickMeetingId.value && !quickSelectableMeetings.value.some((meeting) => meeting.id === quickMeetingId.value)) quickMeetingId.value = '';
});

const quickSelectableMeetings = computed(() => store.meetings.filter((meeting) => !quickProjectId.value || meeting.projectId === quickProjectId.value || (meeting.relatedProjectIds ?? []).includes(quickProjectId.value)));
const quickTarget = computed({
  get: () => quickMeetingId.value ? `meeting:${quickMeetingId.value}` : quickItemId.value,
  set: (value: string) => {
    quickMeetingId.value = value.startsWith('meeting:') ? value.slice(8) : '';
    quickItemId.value = quickMeetingId.value ? '' : value;
    const meeting = store.meetings.find((entry) => entry.id === quickMeetingId.value);
    if (meeting?.projectId && !quickProjectId.value) quickProjectId.value = meeting.projectId;
  },
});

watch(quickItemId, (iid) => {
  quickRecurringOccurrenceDate.value = '';
  if (iid && !quickProjectId.value) {
    const linked = store.workItems.find((w) => w.id === iid);
    if (linked?.projectId) {
      quickProjectId.value = linked.projectId;
    }
  }
});

const quickRecurringItem = computed(() => store.workItems.find((item) => item.id === quickItemId.value && item.recurrence));

function handleBarClick(ev: CalendarSpanEvent): void {
  if (ev.targetType === 'item' && ev.targetId) {
    store.openInspector('item', ev.targetId);
  } else if (ev.targetType === 'meeting' && ev.targetId) {
    const meeting = store.meetings.find((entry) => entry.id === ev.targetId);
    if (ev.cancelled && meeting?.seriesId && meeting.occurrenceDate) store.openMeetingOccurrence(meeting.seriesId, meeting.occurrenceDate, ev.startDate);
    else if (ev.occurrenceDate) store.openMeetingOccurrence(ev.targetId, ev.occurrenceDate, ev.startDate);
    else store.openMeeting(ev.targetId);
  } else if (ev.targetType === 'milestone') {
    store.navigate('milestones');
  } else if (ev.targetType === 'worklog' && ev.targetId) {
    selectedDate.value = ev.targetId;
  }
}

function meetingLogInfo(log: Worklog) {
  return resolveMeetingWorklog(log, store.meetings);
}

function openMeetingLog(log: Worklog): void {
  const info = meetingLogInfo(log);
  if (!info.target) return;
  if (info.target.recurrence && log.meetingOccurrenceDate && info.date &&
      meetingOccurrences(info.target, info.date, info.date).some((occurrence) => occurrence.key === log.meetingOccurrenceDate)) {
    store.openMeetingOccurrence(info.target.id, log.meetingOccurrenceDate, info.date);
  } else {
    store.openMeeting(info.target.id);
  }
}

function barStyle(bar: PlacedTrackBar): Record<string, string> {
  const style: Record<string, string> = {
    gridColumn: `${bar.startCol} / span ${bar.span}`,
    gridRow: `${bar.lane}`,
  };
  if (bar.event.cancelled) {
    style.backgroundColor = 'var(--bg-surface-2)';
    style.color = 'var(--text-muted)';
    style.borderColor = 'var(--border-hairline)';
    return style;
  }
  if ((bar.event.kind === 'item' || bar.event.kind === 'recurring') && bar.event.color) {
    style.backgroundColor = `${bar.event.color}1F`;
    style.color = bar.event.color;
    style.borderColor = `${bar.event.color}40`;
  } else if (bar.event.kind === 'recurring') {
    style.backgroundColor = 'var(--accent-soft)';
    style.color = 'var(--accent)';
    style.borderColor = 'rgba(59, 91, 219, 0.28)';
  } else if (bar.event.kind === 'due') {
    const isOverdue = bar.event.startDate < today.value;
    style.backgroundColor = isOverdue ? 'var(--danger-soft)' : 'var(--accent-soft)';
    style.color = isOverdue ? 'var(--danger)' : 'var(--accent)';
    style.borderColor = isOverdue ? 'rgba(220, 38, 38, 0.3)' : 'rgba(59, 91, 219, 0.28)';
  } else if (bar.event.kind === 'followup') {
    style.backgroundColor = 'var(--warn-soft)';
    style.color = 'var(--warn)';
    style.borderColor = 'rgba(217, 119, 6, 0.28)';
  }
  return style;
}

function submitQuickLog(): void {
  const cleanNote = quickNote.value.trim();
  if (!cleanNote) return;
  const rawH = String(quickHours.value ?? '').trim();
  const parsedH = rawH ? Number(rawH) : null;
  if (parsedH !== null && (!Number.isFinite(parsedH) || parsedH <= 0 || parsedH > 24)) {
    store.pushToast('工时须留空或填写 0~24 之间的数值', 'warn');
    return;
  }
  const effectiveProjId =
    quickProjectId.value ||
    (quickItemId.value ? store.workItems.find((w) => w.id === quickItemId.value)?.projectId || '' : '');
  const targetPersonId =
    personFilter.value !== 'ALL' &&
    store.internalActivePeople.some((p) => p.id === personFilter.value)
      ? personFilter.value
      : 'U-ME';
  const meeting = store.meetings.find((entry) => entry.id === quickMeetingId.value);
  const occurrence = meeting?.recurrence ? meetingOccurrences(meeting, selectedDate.value, selectedDate.value)[0] : undefined;
  if (meeting?.recurrence && !occurrence) {
    store.pushToast('所选日期不是该系列的有效场次，请选择当日会议或其他关联对象', 'warn');
    return;
  }
  if (quickRecurringItem.value && !quickRecurringOccurrenceDate.value) {
    store.pushToast('请选择周期任务的期次', 'warn');
    return;
  }
  const added = store.addWorklog(
    effectiveProjId,
    quickItemId.value,
    parsedH,
    cleanNote,
    selectedDate.value,
    targetPersonId,
    true,
    {
      ...(meeting ? { meetingId: meeting.id, ...(occurrence ? { meetingOccurrenceDate: occurrence.key } : {}) } : {}),
      ...(quickRecurringItem.value ? { recurringOccurrenceDate: quickRecurringOccurrenceDate.value } : {}),
    }
  );
  if (!added) return;
  quickNote.value = '';
  quickHours.value = '';
}

function confirmDeleteLog(wl: Worklog): void {
  store.openConfirmDialog({
    title: '确认删除工作记录',
    message: `确定删除 ${wl.date} 的记录「${wl.note.slice(0, 40)}」？`,
    confirmText: '确认删除',
    onConfirm: () => store.deleteWorklog(wl.id),
  });
}

function openYearDay(ymd: string): void {
  anchorDate.value = ymd;
  selectedDate.value = ymd;
  mode.value = 'month';
}
</script>

<template>
  <div>
    <!-- Clean Apple-Calendar-Style Toolbar -->
    <div class="cal-toolbar">
      <div class="cal-title">
        {{ headerTitle.main }}
        <span>{{ headerTitle.sub }}</span>
      </div>

      <div class="seg-group" role="tablist" aria-label="日历视图切换">
        <button
          v-for="t in MODE_TABS"
          :key="t.key"
          type="button"
          class="seg-btn"
          :class="{ active: mode === t.key }"
          @click="mode = t.key"
        >
          {{ t.label }}
        </button>
      </div>

      <div class="cal-filter-cluster">
        <select v-model="personFilter" class="mini-select cal-person-select" aria-label="筛选人员" :title="personFilter === 'ALL' ? (includeInactiveOrExternal ? '全部成员（含停用/外部）' : '全部项目成员') : (selectablePeople.find((person) => person.id === personFilter)?.name || personFilter)">
          <option value="ALL">
            {{ includeInactiveOrExternal ? '全部成员（含停用/外部）' : '全部项目成员' }}
          </option>
          <option v-for="p in selectablePeople" :key="p.id" :value="p.id">
            {{ p.name }}{{ p.archived ? '（已停用）' : '' }}{{ p.external ? '（外部）' : '' }}
          </option>
        </select>

        <label
          class="cal-inactive-toggle"
          title="开启后可在人员筛选与日历视图中纳入已停用及外部人员供历史查询"
        >
          <input v-model="includeInactiveOrExternal" type="checkbox" class="cal-checkbox" />
          <span>含停用/外部</span>
        </label>

        <select v-model="projectFilter" class="mini-select cal-project-select" aria-label="筛选项目" :title="!projectFilter ? '全部项目' : projectFilter === 'COMMON' ? '跨项目日常' : (store.getProject(projectFilter)?.name || projectFilter)">
          <option value="">全部项目</option>
          <option value="COMMON">跨项目日常</option>
          <option v-for="p in store.activeProjects" :key="p.id" :value="p.id">{{ p.name }}</option>
          <option v-for="p in store.archivedProjects" :key="p.id" :value="p.id">{{ p.name }}（已归档）</option>
        </select>

        <button
          type="button"
          class="btn-secondary"
          :class="{ 'cal-toggle-active': showItems }"
          @click="showItems = !showItems"
        >
          {{ showItems ? '含跨天事项条' : '仅工时与日程' }}
        </button>

        <div class="cal-nav-group">
          <button type="button" class="icon-btn" title="上一周期" @click="stepRange(-1)">
            <ChevronLeft :size="15" />
          </button>
          <button type="button" class="btn-secondary cal-today-btn" @click="jumpToday">
            今天
          </button>
          <button type="button" class="icon-btn" title="下一周期" @click="stepRange(1)">
            <ChevronRight :size="15" />
          </button>
        </div>
      </div>
    </div>

    <!-- First-Screen Split Layout (Month / Week) or Stacked (Year / Day) -->
    <div :class="mode === 'month' || mode === 'week' ? 'cal-split-layout' : undefined">
      <div v-if="mode !== 'day'" class="cal-main-col">
        <!-- MONTH VIEW: True Multi-Day Spanning Track Architecture -->
        <div
          v-if="mode === 'month'"
          class="cal-board cal-board-flush"
        >
          <div class="cal-weekdays">
            <div
              v-for="(wd, idx) in WEEKDAYS"
              :key="wd"
              class="cal-weekday"
              :class="{ weekend: idx >= 5 }"
            >
              {{ wd }}
            </div>
          </div>

          <div
            v-for="week in monthWeeks"
            :key="week.key"
            class="cal-week-row"
          >
            <!-- Layer 1: 7 Clickable Day Backgrounds -->
            <div class="cal-week-bg">
              <div
                v-for="d in week.days"
                :key="d.date"
                class="cal-day-bg"
                :class="{
                  weekend: d.isWeekend,
                  'other-month': !d.inMonth,
                  selected: selectedDate === d.date,
                }"
                @click="selectedDate = d.date"
              />
            </div>

            <!-- Layer 2: Day Numbers & Daily Hours Mini Label -->
            <div class="cal-week-days-header">
              <div v-for="d in week.days" :key="d.date" class="cal-day-header-cell">
                <span v-if="d.hours > 0" class="cal-day-hours-mini">
                  {{ d.hours.toFixed(1) }}h
                </span>
                <span
                  class="cal-day-num"
                  :class="{ 'other-month': !d.inMonth, today: d.isToday }"
                >
                  {{ d.dayNum === 1 ? `${d.monthNum}月1日` : d.dayNum }}
                </span>
              </div>
            </div>

            <!-- Layer 3: Continuous Multi-Day Spanning Bars -->
            <div class="cal-week-tracks">
              <div
                v-for="bar in week.visibleBars"
                :key="`${week.key}-${bar.event.id}`"
                class="cal-span-bar"
                :class="[
                  `kind-${bar.event.kind}`,
                  { 'cont-left': bar.contLeft, 'cont-right': bar.contRight },
                ]"
                :style="barStyle(bar)"
                :title="`${bar.event.title}（${bar.event.startDate}${bar.event.endDate !== bar.event.startDate ? ` ~ ${bar.event.endDate}` : ''}）`"
                @click.stop="handleBarClick(bar.event)"
              >
                <span
                  v-if="bar.event.color && !bar.contLeft"
                  class="cal-span-dot"
                  :style="{ background: bar.event.color }"
                />
                <span
                  v-else-if="bar.event.kind === 'due' && !bar.contLeft"
                  class="cal-span-dot"
                  :class="bar.event.startDate < today ? 'is-danger' : 'is-accent'"
                />
                <span
                  v-else-if="bar.event.kind === 'followup' && !bar.contLeft"
                  class="cal-span-dot is-warn"
                />
                <span class="cal-span-label">
                  {{ bar.contLeft ? `↳ ${bar.event.title}` : bar.event.title }}
                </span>
              </div>
            </div>

            <!-- Layer 4: Overflow "+N 更多" Indicators -->
            <div v-if="week.days.some((d) => d.overflowCount > 0)" class="cal-more-row">
              <div v-for="d in week.days" :key="d.date">
                <button
                  v-if="d.overflowCount > 0"
                  type="button"
                  class="cal-more-btn"
                  @click="selectedDate = d.date"
                >
                  +{{ d.overflowCount }} 更多
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- WEEK VIEW: Spanning Multi-Day Tracks + 7 Daily Columns -->
        <div
          v-else-if="mode === 'week'"
          class="cal-board cal-board-flush"
        >
          <div class="cal-weekdays">
            <div
              v-for="(d, idx) in currentWeekRow.days"
              :key="d.date"
              class="cal-weekday cal-weekday-clickable"
              :class="{ weekend: idx >= 5 }"
              @click="selectedDate = d.date"
            >
              <span>{{ WEEKDAYS[idx] }}</span>
              <span
                class="cal-day-num cal-week-day-num"
                :class="{ today: d.isToday }"
              >
                {{ d.monthNum }}/{{ d.dayNum }}
              </span>
            </div>
          </div>

          <div class="cal-week-row cal-week-row-tall">
            <div class="cal-week-bg">
              <div
                v-for="d in currentWeekRow.days"
                :key="d.date"
                class="cal-day-bg"
                :class="{ weekend: d.isWeekend, selected: selectedDate === d.date }"
                @click="selectedDate = d.date"
              />
            </div>
            <div class="cal-week-days-header">
              <div v-for="d in currentWeekRow.days" :key="d.date" class="cal-day-header-cell">
                <span v-if="d.hours > 0" class="cal-day-hours-mini">合计 {{ d.hours.toFixed(1) }}h</span>
              </div>
            </div>
            <div class="cal-week-tracks">
              <div
                v-for="bar in currentWeekRow.visibleBars"
                :key="`wk-${bar.event.id}`"
                class="cal-span-bar"
                :class="[
                  `kind-${bar.event.kind}`,
                  { 'cont-left': bar.contLeft, 'cont-right': bar.contRight },
                ]"
                :style="barStyle(bar)"
                :title="`${bar.event.title}（${bar.event.startDate}${bar.event.endDate !== bar.event.startDate ? ` ~ ${bar.event.endDate}` : ''}）`"
                @click.stop="handleBarClick(bar.event)"
              >
                <span
                  v-if="bar.event.color && !bar.contLeft"
                  class="cal-span-dot"
                  :style="{ background: bar.event.color }"
                />
                <span
                  v-else-if="bar.event.kind === 'due' && !bar.contLeft"
                  class="cal-span-dot"
                  :class="bar.event.startDate < today ? 'is-danger' : 'is-accent'"
                />
                <span
                  v-else-if="bar.event.kind === 'followup' && !bar.contLeft"
                  class="cal-span-dot is-warn"
                />
                <span class="cal-span-label">{{ bar.event.title }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- YEAR VIEW: 12 Clean Mini-Month Cards -->
        <div v-else-if="mode === 'year'" class="cal-year-grid cal-year-grid-spaced">
          <div v-for="m in yearMonths" :key="m.month" class="mini-cal-card">
            <div class="mini-cal-title">
              {{ m.month }} 月
            </div>
            <div class="mini-cal-grid">
              <span
                v-for="wd in ['一', '二', '三', '四', '五', '六', '日']"
                :key="wd"
                class="mini-cal-wd"
              >
                {{ wd }}
              </span>
              <template v-for="(c, i) in m.cells" :key="i">
                <span v-if="!c" />
                <span
                  v-else
                  class="mini-cal-day"
                  :class="{ today: c.isToday }"
                  :style="{
                    ...(!c.isToday && c.hours > 0
                      ? {
                          background:
                            c.hours > store.hoursPerDay
                              ? 'var(--warn-soft)'
                              : c.hours >= store.hoursPerDay
                                ? 'var(--ok-soft)'
                                : 'var(--accent-soft)',
                          color:
                            c.hours > store.hoursPerDay
                              ? 'var(--warn)'
                              : c.hours >= store.hoursPerDay
                                ? 'var(--ok)'
                                : 'var(--accent)',
                          fontWeight: 600,
                        }
                      : {}),
                    ...(calendarRecurringDates.has(c.date) ? { boxShadow: 'inset 0 -2px 0 var(--accent)' } : {}),
                    ...(calendarMeetingDates.has(c.date) ? { outline: '1px solid var(--violet)' } : calendarCancelledMeetingDates.has(c.date) ? { outline: '1px solid var(--text-muted)' } : {}),
                  }"
                  :title="`${c.date}${c.hours > 0 ? ` · ${c.hours.toFixed(1)}h` : ''}${calendarRecurringDates.has(c.date) ? ' · 有周期任务' : ''}${calendarMeetingDates.has(c.date) ? ' · 有会议' : ''}${calendarCancelledMeetingDates.has(c.date) ? ' · 有已取消会议' : ''}`"
                  @click="openYearDay(c.date)"
                >
                  {{ c.day }}
                </span>
              </template>
            </div>
          </div>
        </div>

        <div
          v-if="(mode === 'month' || mode === 'week') && scheduledItems.length === 0"
          class="cal-empty-schedule-hint"
        >
          仅对设置了「排期开始~结束」的事项绘制跨天长条，可在事项右侧详情中设置排期。
        </div>
      </div>

      <!-- SELECTED DAY DETAIL + COMPACT QUICK LOG (Right rail in Month/Week, full width in Day/Year) -->
      <div
        class="panel-card cal-side-card"
        :class="{ 'cal-side-flush': mode === 'month' || mode === 'week' }"
      >
        <section class="panel-body padded cal-recurring-section" aria-label="本周固定事项">
          <div class="cal-recurring-head">
            <div>
              <strong class="cal-recurring-title">本周固定事项</strong>
              <span class="mono cal-recurring-range">{{ recurringWeekStart.slice(5) }} ~ {{ recurringWeekEnd.slice(5) }}</span>
            </div>
            <button type="button" class="text-btn" @click="showRecurringModal = true">+ 周期任务</button>
          </div>
          <div v-if="recurringWeekEntries.length" class="source-chip-list">
            <button v-for="entry in recurringWeekEntries" :key="`${entry.item.id}-${entry.date}`" type="button" class="source-row cal-recurring-row" @click="store.openInspector('item', entry.item.id)">
              <span class="mono cal-recurring-date">{{ entry.date.slice(5) }}</span>
              <span class="cal-recurring-name">{{ entry.item.title }}</span>
              <span v-if="entry.item.recurringCompletions?.some((completion) => completion.occurrenceDate === entry.date)" class="cal-recurring-done">有完成记录</span>
            </button>
          </div>
          <div v-else class="cal-muted-sm">本周没有固定事项</div>
        </section>
        <div class="panel-head cal-day-head">
          <div class="panel-title">
            <span class="mono">{{ selectedDate }}</span>
            <span>当日明细与快速补录</span>
            <span v-if="selectedDayHoliday" class="pill" :class="selectedDayHoliday.type === 'holiday' ? 'danger' : 'warn'">
              {{ selectedDayHoliday.label }}
            </span>
          </div>
          <span class="mono tabular cal-day-hours-summary">
            实际 <strong>{{ selectedDayHours.toFixed(1) }}h</strong>
            <span v-if="selectedDayPlannedHours"> · 计划 {{ selectedDayPlannedHours.toFixed(1) }}h</span>
            <span class="cal-day-mandays">
              ({{ store.hoursToManDays(selectedDayHours).toFixed(2) }}人天)
            </span>
          </span>
        </div>

        <div class="cal-create-triggers">
          <button type="button" class="btn-secondary" @click="startCreate('meeting')">新建会议</button>
          <button type="button" class="btn-secondary" @click="startCreate('需求')">新建需求</button>
          <button type="button" class="btn-secondary" @click="startCreate('任务')">新建任务</button>
        </div>
        <form v-if="createKind" class="panel-body padded cal-create-form" @submit.prevent="submitCreate">
          <strong>在 {{ selectedDate }} 新建{{ createKind === 'meeting' ? '会议' : createKind }}</strong>
          <input v-model="createTitle" class="mini-input cal-full-ctrl" aria-label="新建标题" placeholder="标题" required />
          <select v-model="createProjectId" class="mini-select cal-full-ctrl" aria-label="新建归属项目">
            <option value="">不指定项目</option>
            <option v-for="project in store.projects" :key="project.id" :value="project.id">{{ project.name }}</option>
          </select>
          <template v-if="createKind !== 'meeting'">
            <select v-model="createParentId" class="mini-select cal-full-ctrl" aria-label="上级需求（可选）">
              <option value="">无上级需求</option>
              <option v-for="parent in createParents" :key="parent.id" :value="parent.id">{{ parent.id }} · {{ parent.title }}</option>
            </select>
            <select v-model="createModuleId" class="mini-select cal-full-ctrl" aria-label="合同功能模块（可选）">
              <option value="">合同功能模块：不指定</option>
              <option v-for="module in createModules" :key="module.id" :value="module.id">{{ module.label }}</option>
            </select>
            <MentionEditor v-model="createSummary" class="mini-input" :rows="2" aria-label="事项摘要（可选）" placeholder="摘要与背景说明（可选）" />
            <label class="cal-create-field"><span>排期结束</span> <input v-model="createEndDate" type="date" class="mini-input cal-create-date" :min="selectedDate" required /></label>
            <label class="cal-create-field"><span>截止日期（可选）</span> <input v-model="createDueDate" type="date" class="mini-input cal-create-date" /></label>
          </template>
          <template v-else>
            <label class="cal-create-field"><span>开始时间（可选）</span> <input v-model="createTime" type="time" class="mini-input cal-create-date" aria-label="会议开始时间（可选）" /></label>
            <MentionEditor v-model="createSummary" class="mini-input" :rows="2" aria-label="会议摘要（可选）" placeholder="会前背景、议题或提醒（可选）" />
            <select v-model="createFrequency" class="mini-select cal-full-ctrl" aria-label="会议重复频率">
              <option value="">不重复</option><option value="daily">每天</option><option value="weekly">每周</option><option value="monthly">每月</option>
            </select>
            <label v-if="createFrequency" class="cal-create-field"><span>重复至（可选）</span> <input v-model="createUntil" type="date" class="mini-input cal-create-date" :min="selectedDate" /></label>
          </template>
          <div class="cal-create-actions"><button type="submit" class="btn-primary">保存</button><button type="button" class="btn-secondary" @click="createKind = ''">取消</button></div>
        </form>

        <!-- Compact Stacked Quick Worklog Form -->
        <form
          class="cal-quick-form"
          @submit.prevent="submitQuickLog"
        >
          <div class="cal-quick-top-row">
            <select v-model="quickProjectId" class="mini-select cal-quick-project" aria-label="补录项目">
              <option value="">日常跨项目协调</option>
              <option v-for="p in store.activeProjects" :key="p.id" :value="p.id">{{ p.name }}</option>
              <optgroup v-if="store.archivedProjects.length > 0" label="已归档项目">
                <option v-for="p in store.archivedProjects" :key="p.id" :value="p.id">
                  {{ p.name }}（已归档）
                </option>
              </optgroup>
            </select>
            <input
              v-model="quickHours"
              type="number"
              step="0.5"
              min="0"
              max="24"
              class="mini-input tabular cal-quick-hours"
              placeholder="工时(h)"
              aria-label="工时小时数"
            />
          </div>
          <select v-model="quickTarget" class="mini-select cal-full-ctrl" aria-label="关联事项或会议">
            <option value="">请选择需求、任务或会议</option>
            <optgroup v-if="quickActiveSelectableItems.length > 0" label="需求、任务与周期任务">
              <option v-for="w in quickActiveSelectableItems" :key="w.id" :value="w.id">
                {{ w.id }} · {{ w.recurrence ? '[周期任务] ' : '' }}{{ w.title }}
              </option>
            </optgroup>
            <optgroup v-if="quickSelectableMeetings.length" label="会议">
              <option v-for="meeting in quickSelectableMeetings" :key="meeting.id" :value="`meeting:${meeting.id}`">{{ meeting.date.slice(0, 10) }} · {{ meeting.title }}{{ meeting.recurrence ? '（系列）' : '' }}</option>
            </optgroup>
            <optgroup
              v-if="quickClosedSelectableItems.length > 0"
              label="已完成 / 已终止（可补录历史工时）"
            >
              <option v-for="w in quickClosedSelectableItems" :key="w.id" :value="w.id">
                {{ w.id }} · [{{ w.status }}] {{ w.title }}
              </option>
            </optgroup>
          </select>
          <RecurringOccurrenceInput v-if="quickRecurringItem" v-model="quickRecurringOccurrenceDate" :item="quickRecurringItem" :anchor-date="selectedDate" label="补录期次" />
          <div class="cal-quick-bottom-row">
            <div class="cal-quick-note-wrap">
              <MentionEditor v-model="quickNote" compact rows="1" class="mini-input" placeholder="工作内容" title="支持输入 @人员" aria-label="工作内容说明" @keydown.enter.exact.prevent="submitQuickLog" />
            </div>
            <button type="submit" class="btn-primary cal-quick-submit" :disabled="!quickNote.trim() || !quickTarget">
              记入当日
            </button>
          </div>
        </form>

        <div class="panel-body padded cal-day-sections">
          <!-- 1. Scheduled WorkItems covering Selected Day -->
          <div v-if="selectedDayItems.length > 0">
            <div class="cal-section-label">
              排期覆盖当日 ({{ selectedDayItems.length }})
            </div>
            <div class="source-chip-list">
              <div
                v-for="entry in selectedDayItems"
                :key="entry.item.id"
                class="source-row cal-clickable-row"
                @click="store.openInspector('item', entry.item.id)"
              >
                <div class="cal-row-lead">
                  <span
                    class="cal-span-dot cal-dot-top"
                    :style="{ background: store.getProject(entry.item.projectId)?.color || 'var(--accent)' }"
                  />
                  <div class="cal-row-body">
                    <div class="cal-row-title">
                      {{ entry.item.title }}
                    </div>
                    <div class="mono cal-row-meta">
                      {{ entry.item.id }} · {{ entry.startDate }} ~ {{ entry.endDate }}
                    </div>
                    <div v-if="entry.item.summary" class="followup-summary"><MentionText :text="entry.item.summary" /></div>
                    <div
                      v-if="latestActivityByItemId.get(entry.item.id)"
                      class="followup-summary cal-latest-activity"
                    >
                      <span class="cal-activity-prefix">最新 {{ latestActivityByItemId.get(entry.item.id)!.date.slice(5) }}：</span><MentionText :text="latestActivityByItemId.get(entry.item.id)!.text" />
                    </div>
                  </div>
                </div>
                <span class="pill slate cal-pill-compact">{{ entry.item.status }}</span>
              </div>
            </div>
          </div>

          <!-- 1b. Due Items on Selected Day -->
          <div v-if="selectedDayDueItems.length > 0">
            <div class="cal-section-label">
              当日截止待办 ({{ selectedDayDueItems.length }})
            </div>
            <div class="source-chip-list">
              <div
                v-for="w in selectedDayDueItems"
                :key="`due-${w.id}`"
                class="source-row cal-clickable-row"
                :class="selectedDate < today ? 'cal-due-overdue' : 'cal-due-upcoming'"
                @click="store.openInspector('item', w.id)"
              >
                <div class="cal-row-lead">
                  <CalendarClock
                    :size="12"
                    class="cal-row-icon"
                    :class="selectedDate < today ? 'is-danger' : 'is-accent'"
                  />
                  <div class="cal-row-text">
                    <span class="mono cal-row-id">{{ w.id }}</span>
                    {{ w.title }}
                    <div v-if="w.summary" class="followup-summary"><MentionText :text="w.summary" /></div>
                    <div
                      v-if="latestActivityByItemId.get(w.id)"
                      class="followup-summary cal-latest-activity"
                    >
                      <span class="cal-activity-prefix">最新 {{ latestActivityByItemId.get(w.id)!.date.slice(5) }}：</span><MentionText :text="latestActivityByItemId.get(w.id)!.text" />
                    </div>
                  </div>
                </div>
                <span
                  class="pill cal-pill-compact"
                  :class="selectedDate < today ? 'danger' : 'accent'"
                >
                  {{ selectedDate < today ? '已超期' : '截止' }}
                </span>
              </div>
            </div>
          </div>

          <!-- 2. Follow-up Reminders on Selected Day -->
          <div v-if="selectedDayFollowups.length > 0">
            <div class="cal-section-label">
              当日跟进提醒 ({{ selectedDayFollowups.length }})
            </div>
            <div class="source-chip-list">
              <div
                v-for="w in selectedDayFollowups"
                :key="w.id"
                class="source-row cal-clickable-row cal-followup-row"
                @click="store.openInspector('item', w.id)"
              >
                <div class="cal-row-lead">
                  <Bell :size="12" class="cal-followup-icon" />
                  <div class="cal-row-text">
                    <span class="mono cal-row-id">{{ w.id }}</span>
                    {{ w.title }}
                    <div v-if="w.nextAction?.trim()" class="followup-summary cal-followup-action">
                      <span class="cal-followup-prefix">提醒：</span><MentionText :text="w.nextAction" />
                    </div>
                    <template v-else>
                      <div v-if="w.summary" class="followup-summary"><MentionText :text="w.summary" /></div>
                      <div
                        v-if="latestActivityByItemId.get(w.id)"
                        class="followup-summary cal-latest-activity"
                      >
                        <span class="cal-activity-prefix">最新 {{ latestActivityByItemId.get(w.id)!.date.slice(5) }}：</span><MentionText :text="latestActivityByItemId.get(w.id)!.text" />
                      </div>
                    </template>
                  </div>
                </div>
                <span class="pill warn cal-pill-compact">跟进</span>
              </div>
            </div>
          </div>

          <!-- 3 & 4. Milestones & Meetings on Selected Day -->
          <div v-if="selectedDayMilestones.length > 0 || selectedDayMeetings.length > 0">
            <div class="cal-section-label">
              里程碑与会议 ({{ selectedDayMilestones.length + selectedDayMeetings.length }})
            </div>
            <div class="source-chip-list">
              <div
                v-for="ms in selectedDayMilestones"
                :key="ms.id"
                class="source-row cal-clickable-row cal-milestone-row"
                @click="store.navigate('milestones')"
              >
                <div class="cal-row-inline">
                  <Flag :size="12" class="cal-icon-shrink" />
                  <span class="cal-truncate">
                    {{ ms.phase }} · {{ ms.title }}
                  </span>
                </div>
                <span class="pill ok cal-pill-compact">{{ ms.status }}</span>
              </div>
              <div
                v-for="entry in selectedDayMeetings"
                :key="`${entry.meeting.id}-${entry.occurrenceDate || entry.date}`"
                class="source-row cal-clickable-row cal-meeting-row"
                @click="entry.cancelled && entry.meeting.seriesId && entry.meeting.occurrenceDate ? store.openMeetingOccurrence(entry.meeting.seriesId, entry.meeting.occurrenceDate, entry.date) : entry.occurrenceDate ? store.openMeetingOccurrence(entry.meeting.id, entry.occurrenceDate, entry.date) : store.openMeeting(entry.meeting.id)"
              >
                <div class="cal-row-inline">
                  <Mic :size="12" class="cal-icon-shrink" />
                  <div class="cal-meeting-title" :class="{ 'is-cancelled': entry.cancelled }">
                    {{ entry.meeting.title }}
                    <div v-if="entry.meeting.summary" class="followup-summary"><MentionText :text="entry.meeting.summary" /></div>
                  </div>
                </div>
                <span class="pill cal-pill-compact" :class="entry.cancelled ? 'slate' : 'violet'">{{ entry.cancelled ? '已取消' : '会议' }}</span>
              </div>
            </div>
          </div>

          <!-- 5. Non-worklog Item Progress Activities on Selected Day -->
          <div v-if="selectedDayActivities.length > 0">
            <div class="cal-section-label">
              当日事项推进记录 ({{ selectedDayActivities.length }})
            </div>
            <div class="source-chip-list">
              <div
                v-for="entry in selectedDayActivities"
                :key="`${entry.item.id}-${entry.activity.id}`"
                class="source-row cal-clickable-row cal-activity-row"
                @click="store.openInspector('item', entry.item.id)"
              >
                <div class="cal-activity-head">
                  <div class="cal-activity-badges">
                    <span class="item-ref-tag cal-ref-tag">{{ entry.item.id }}</span>
                    <span class="cal-activity-item-title">{{ entry.item.title }}</span>
                  </div>
                  <span v-if="entry.activity.actor" class="cal-activity-actor">{{ entry.activity.actor }}</span>
                </div>
                <div class="cal-worklog-note">
                  <MentionText :text="entry.activity.text" />
                </div>
              </div>
            </div>
          </div>

          <!-- 6. Daily Worklogs List -->
          <div v-if="selectedDayWorklogs.length > 0">
            <div class="cal-section-label">
              当日工时记录 ({{ selectedDayWorklogs.length }})
            </div>
            <div class="source-chip-list">
              <div
                v-for="wl in selectedDayWorklogs"
                :key="wl.id"
                class="source-row cal-worklog-row"
              >
                <div class="cal-worklog-head">
                  <div class="cal-worklog-badges">
                    <strong class="cal-worklog-person">
                      {{ store.getPerson(wl.personId).name.split(' ')[0] }}
                    </strong>
                    <span v-if="wl.projectId" class="pill slate pill-square cal-pill-tiny">
                      {{ store.getProject(wl.projectId)?.name || wl.projectId }}
                    </span>
                    <span v-else class="pill accent pill-square cal-pill-tiny">日常协调</span>
                    <span
                      v-if="wl.itemId"
                      class="item-ref-tag cal-ref-tag"
                      @click="store.openInspector('item', wl.itemId)"
                    >
                      {{ wl.itemId }}
                    </span>
                    <span v-else-if="wl.itemTitle" class="pill slate cal-deleted-item">{{ wl.itemTitle }}（已删除）</span>
                    <span v-if="wl.recurringOccurrenceDate" class="mono cal-occurrence-tag">期次 {{ wl.recurringOccurrenceDate }}</span>
                    <template v-if="wl.meetingId || wl.meetingTitle">
                      <button v-if="meetingLogInfo(wl).target" type="button" class="item-ref-tag cal-meeting-ref-btn" @click="openMeetingLog(wl)">
                        会议 · {{ meetingLogInfo(wl).title }}
                      </button>
                      <span v-else class="pill slate pill-square cal-deleted-meeting">会议 · {{ meetingLogInfo(wl).title }}（已删除）</span>
                      <span class="mono cal-occurrence-tag">{{ meetingLogInfo(wl).dateLabel }}<template v-if="meetingLogInfo(wl).date"> {{ meetingLogInfo(wl).date }}</template></span>
                    </template>
                  </div>
                  <div class="cal-worklog-actions">
                    <span v-if="wl.hours !== null" class="mono tabular cal-worklog-hours">
                      {{ wl.hours.toFixed(1) }}h
                    </span>
                    <span v-else class="pill warn cal-pill-tiny">待补</span>
                    <button
                      type="button"
                      class="row-icon-btn danger"
                      title="删除记录"
                      @click="confirmDeleteLog(wl)"
                    >
                      <Trash2 :size="12" />
                    </button>
                  </div>
                </div>
                <div class="cal-worklog-note">
                  <MentionText :text="wl.note" />
                </div>
              </div>
            </div>
          </div>

          <div
            v-if="selectedDayEmpty"
            class="cal-day-empty"
          >
            {{ selectedDate }} {{ selectedDayHasRecurring ? '固定事项见上方，暂无其他排期、跟进或工时记录' : '暂无排期、跟进或工时记录' }}，可在上方直接补录。
          </div>
        </div>
      </div>
    </div>
    <RecurringTaskModal v-if="showRecurringModal" :initial-date="selectedDate" :default-project-id="projectFilter === 'COMMON' ? '' : projectFilter" @close="showRecurringModal = false" @created="showRecurringModal = false" />
  </div>
</template>

<style scoped>
.cal-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.cal-title {
  font-size: 21px;
  font-weight: 700;
  letter-spacing: -0.025em;
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  color: var(--text-primary);
}

.cal-title span {
  font-weight: 400;
  color: var(--text-muted);
}

.cal-filter-cluster {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
}

.cal-person-select {
  min-width: 0;
  max-width: min(100%, 200px);
}

.cal-inactive-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}

.cal-checkbox {
  cursor: pointer;
}

.cal-project-select {
  min-width: 0;
  max-width: min(100%, 280px);
}

.cal-toggle-active {
  border-color: var(--accent);
  color: var(--accent);
}

.cal-nav-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.cal-today-btn {
  height: var(--ctrl-h-sm);
}

.cal-split-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 340px;
  gap: 14px;
  align-items: start;
}

@container main-canvas (max-width: 1040px) {
  .cal-split-layout {
    grid-template-columns: 1fr;
  }
}

.cal-main-col {
  min-width: 0;
}

.cal-board {
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  overflow: hidden;
  margin-bottom: 14px;
}

.cal-board-flush {
  margin-bottom: 0;
}

.cal-weekdays {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-surface-2);
}

.cal-weekday {
  padding: 7px 10px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  text-align: right;
}

.cal-weekday.weekend {
  color: var(--text-faint);
}

.cal-weekday-clickable {
  cursor: pointer;
}

.cal-week-day-num {
  margin-left: 4px;
}

.cal-week-row {
  position: relative;
  border-bottom: 1px solid var(--border-hairline);
  min-height: 92px;
  display: flex;
  flex-direction: column;
}

.cal-week-row:last-child {
  border-bottom: none;
}

.cal-week-row-tall {
  min-height: 220px;
}

.cal-week-bg {
  position: absolute;
  inset: 0;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  pointer-events: auto;
}

.cal-day-bg {
  border-right: 1px solid var(--border-hairline);
  cursor: pointer;
  transition: background 0.1s;
}

.cal-day-bg:last-child {
  border-right: none;
}

.cal-day-bg.weekend {
  background: rgba(148, 163, 184, 0.04);
}

.cal-day-bg.other-month {
  background: var(--bg-shell);
}

.cal-day-bg:hover {
  background: var(--bg-hover);
}

.cal-day-bg.selected {
  background: var(--bg-active);
  box-shadow: inset 0 0 0 1.5px var(--accent);
}

.cal-week-days-header {
  position: relative;
  z-index: 2;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  pointer-events: none;
}

.cal-day-header-cell {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 7px 3px;
  min-width: 0;
}

.cal-day-hours-mini {
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 600;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}

.cal-day-num {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
  margin-left: auto;
  padding: 1px 6px;
  border-radius: 99px;
  line-height: 18px;
}

.cal-day-num.other-month {
  color: var(--text-faint);
  font-weight: 450;
}

.cal-day-num.today {
  background: var(--danger);
  color: #fff;
  padding: 1px 7px;
}

.cal-week-tracks {
  position: relative;
  z-index: 3;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  grid-auto-rows: 22px;
  row-gap: 3px;
  padding: 2px 0 8px;
  pointer-events: none;
}

.cal-span-bar {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  margin: 0 3px;
  padding: 0 7px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 550;
  line-height: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  transition: filter 0.1s;
  border: 1px solid transparent;
}

.cal-span-bar:hover {
  filter: brightness(0.95);
}

.cal-span-bar.cont-left {
  margin-left: 0;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
  border-left: none;
}

.cal-span-bar.cont-right {
  margin-right: 0;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
  border-right: none;
}

.cal-span-bar.kind-holiday {
  background: rgba(239, 68, 68, 0.14);
  color: #dc2626;
}

:global([data-theme="dark"]) .cal-span-bar.kind-holiday {
  background: rgba(239, 68, 68, 0.24);
  color: #fca5a5;
}

.cal-span-bar.kind-workday {
  background: rgba(217, 119, 6, 0.14);
  color: #b45309;
}

:global([data-theme="dark"]) .cal-span-bar.kind-workday {
  background: rgba(245, 158, 11, 0.22);
  color: #fcd34d;
}

.cal-span-bar.kind-item {
  background: var(--accent-soft);
  color: var(--accent);
}

.cal-span-bar.kind-milestone {
  background: var(--ok-soft);
  color: var(--ok);
}

.cal-span-bar.kind-meeting {
  background: var(--violet-soft);
  color: var(--violet);
}

.cal-span-bar.kind-worklog {
  background: var(--bg-code);
  color: var(--text-primary);
  border-color: var(--border-hairline);
}

.cal-span-bar.kind-followup {
  background: var(--warn-soft);
  color: var(--warn);
  border-color: rgba(217, 119, 6, 0.25);
}

.cal-span-dot {
  width: 6px;
  height: 6px;
  border-radius: 99px;
  flex-shrink: 0;
}

.cal-span-dot.is-danger {
  background: var(--danger);
}

.cal-span-dot.is-accent {
  background: var(--accent);
}

.cal-span-dot.is-warn {
  background: var(--warn);
}

.cal-dot-top {
  margin-top: 5px;
}

.cal-span-label {
  overflow: hidden;
  text-overflow: ellipsis;
}

.cal-more-row {
  position: relative;
  z-index: 3;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  pointer-events: none;
  padding-bottom: 4px;
}

.cal-more-btn {
  pointer-events: auto;
  justify-self: start;
  margin-left: 6px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 10.5px;
  font-weight: 600;
  padding: 0 4px;
  cursor: pointer;
}

.cal-more-btn:hover {
  color: var(--accent);
}

.cal-year-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(228px, 1fr));
  gap: 12px;
}

.cal-year-grid-spaced {
  margin-bottom: 14px;
}

.mini-cal-card {
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  padding: 10px 11px;
}

.mini-cal-title {
  font-size: 13px;
  font-weight: 650;
  color: var(--text-primary);
}

.mini-cal-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 2px;
  margin-top: 6px;
}

.mini-cal-wd {
  text-align: center;
  font-size: 9.5px;
  color: var(--text-faint);
}

.mini-cal-day {
  height: 22px;
  border-radius: 4px;
  display: grid;
  place-items: center;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  color: var(--text-secondary);
}

.mini-cal-day:hover {
  background: var(--bg-hover);
}

.mini-cal-day.today {
  background: var(--danger);
  color: #fff;
  font-weight: 700;
}

.cal-empty-schedule-hint {
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--text-muted);
  padding: 0 2px;
}

.cal-side-card {
  min-width: 0;
}

.cal-side-flush {
  margin-bottom: 0;
}

.cal-recurring-section {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-hairline);
}

.cal-recurring-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 7px;
}

.cal-recurring-title {
  font-size: 12px;
}

.cal-recurring-range {
  margin-left: 6px;
  font-size: 10.5px;
  color: var(--text-muted);
}

.cal-recurring-row {
  width: 100%;
  text-align: left;
  cursor: pointer;
  gap: 7px;
}

.cal-recurring-date {
  color: var(--accent);
  flex-shrink: 0;
}

.cal-recurring-name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cal-recurring-done {
  font-size: 10px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.cal-muted-sm {
  font-size: 11.5px;
  color: var(--text-muted);
}

.cal-day-head {
  flex-wrap: wrap;
  gap: 6px;
  padding: 9px 12px;
}

.cal-day-hours-summary {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.cal-day-mandays {
  color: var(--text-muted);
}

.cal-create-triggers {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  padding: 8px 12px;
}

.cal-create-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-hairline);
}

.cal-full-ctrl {
  width: 100%;
  min-width: 0;
}

.cal-create-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.cal-create-date {
  flex: 0 0 156px;
  width: 156px;
  height: var(--ctrl-h-sm);
}

.cal-create-actions {
  display: flex;
  gap: 6px;
}

.cal-quick-form {
  padding: 10px 12px;
  background: var(--bg-surface-2);
  border-bottom: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cal-quick-top-row {
  display: flex;
  gap: 6px;
  align-items: center;
}

.cal-quick-project {
  flex: 1;
  min-width: 0;
}

.cal-quick-hours {
  width: 96px;
  flex-shrink: 0;
}

.cal-quick-bottom-row {
  display: flex;
  gap: 6px;
  align-items: center;
}

.cal-quick-note-wrap {
  flex: 1;
  min-width: 0;
}

.cal-quick-submit {
  height: var(--ctrl-h-sm);
  padding: 0 11px;
}

.cal-day-sections {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px;
}

.cal-section-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  margin-bottom: 5px;
}

.cal-clickable-row {
  cursor: pointer;
}

.cal-row-lead {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.cal-row-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.cal-row-body {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}

.cal-row-title {
  font-weight: 550;
  color: var(--text-primary);
}

.cal-row-meta {
  font-size: 10.5px;
  color: var(--text-muted);
}

.cal-row-text {
  min-width: 0;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.cal-row-id {
  font-size: 10.5px;
  color: var(--text-muted);
  margin-right: 4px;
}

.cal-pill-compact {
  font-size: 10px;
  flex-shrink: 0;
}

.cal-pill-tiny {
  font-size: 10px;
}

.cal-due-overdue {
  border-color: rgba(220, 38, 38, 0.3);
}

.cal-due-upcoming {
  border-color: rgba(59, 91, 219, 0.25);
}

.cal-row-icon {
  margin-top: 2px;
  flex-shrink: 0;
}

.cal-row-icon.is-danger {
  color: var(--danger);
}

.cal-row-icon.is-accent {
  color: var(--accent);
}

.cal-todo-row {
  align-items: flex-start;
  gap: 6px;
}

.cal-todo-check-btn {
  width: 20px;
  height: 20px;
  margin-top: 1px;
}

.cal-check-done {
  color: var(--ok);
}

.cal-todo-box {
  width: 10px;
  height: 10px;
  border: 1.5px solid var(--text-muted);
  border-radius: 3px;
  display: inline-block;
}

.cal-todo-content {
  min-width: 0;
  flex: 1;
  font-size: 11.5px;
}

.cal-todo-badges {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  margin-bottom: 2px;
}

.cal-todo-meeting-pill {
  cursor: pointer;
  font-size: 10px;
}

.cal-todo-text {
  word-break: break-word;
  line-height: 1.4;
  color: var(--text-primary);
}

.cal-todo-text.is-done {
  text-decoration: line-through;
  color: var(--text-muted);
}

.cal-followup-row {
  border-color: rgba(217, 119, 6, 0.25);
}

.cal-followup-icon {
  color: var(--warn);
  flex-shrink: 0;
}

.cal-milestone-row {
  color: var(--ok);
}

.cal-meeting-row {
  color: var(--violet);
}

.cal-icon-shrink {
  flex-shrink: 0;
}

.cal-truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cal-meeting-title {
  min-width: 0;
  overflow-wrap: anywhere;
}

.cal-meeting-title.is-cancelled {
  color: var(--text-muted);
}

.cal-worklog-row {
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
}

.cal-worklog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.cal-worklog-badges {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex-wrap: wrap;
}

.cal-worklog-person {
  font-size: 11.5px;
  color: var(--text-primary);
}

.cal-ref-tag {
  font-size: 10.5px;
}

.cal-deleted-item {
  font-size: 10.5px;
  white-space: normal;
  overflow-wrap: anywhere;
}

.cal-occurrence-tag {
  font-size: 10.5px;
  color: var(--text-muted);
}

.cal-meeting-ref-btn {
  font-size: 10.5px;
  max-width: 100%;
  overflow-wrap: anywhere;
  text-align: left;
}

.cal-deleted-meeting {
  font-size: 10px;
  min-width: 0;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}

.cal-worklog-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.cal-worklog-hours {
  font-size: 11.5px;
  font-weight: 650;
  color: var(--accent);
}

.cal-worklog-note {
  font-size: 11.5px;
  color: var(--text-secondary);
  word-break: break-word;
  line-height: 1.45;
}

.cal-day-empty {
  text-align: center;
  padding: 14px 4px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.followup-summary {
  color: var(--text-muted);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  line-height: 1.45;
  white-space: pre-wrap;
}

.cal-latest-activity,
.cal-followup-action {
  margin-top: 2px;
  font-size: 11px;
}

.cal-activity-prefix {
  font-weight: 550;
  color: var(--text-secondary);
}

.cal-followup-prefix {
  font-weight: 600;
  color: var(--warn);
}

.cal-activity-row {
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
}

.cal-activity-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.cal-activity-badges {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
}

.cal-activity-item-title {
  font-size: 11.5px;
  font-weight: 550;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cal-activity-actor {
  font-size: 10.5px;
  color: var(--text-muted);
  flex-shrink: 0;
}
</style>
