<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Check, Pencil, Trash2, X } from 'lucide-vue-next';
import { usePmBookStore } from '@/stores/pmbook';
import MentionEditor from '@/components/MentionEditor.vue';
import { displayMentionText } from '@/utils/mentions';
import RecurringOccurrenceInput from '@/components/RecurringOccurrenceInput.vue';
import { getWeekRange, isDateInWeek } from '@core/week';
import { isPlannedWorklog, resolveDisplayProgress, type DisplayProgressSummary } from '@core/itemActivity';
import { meetingOccurrences, resolveMeetingWorklog } from '@core/meetingSchedule';
import {
  findContractAndModule,
  flattenHierarchyTree,
  resolveItemAttribution,
  resolveWorklogAttribution,
} from '@core/hierarchyRollup';
import type {
  Contract,
  ContractScope,
  WorkItem,
  Worklog,
  WorklogAttributionMode,
  WorklogEntryType,
} from '@/types/pmbook';

type StatPeriod = 'day' | 'week' | 'month' | 'all';

const PERIOD_OPTIONS: Array<{ key: StatPeriod; label: string }> = [
  { key: 'day', label: '今日' },
  { key: 'week', label: '本周' },
  { key: 'month', label: '本月' },
  { key: 'all', label: '全部历史' },
];

const store = usePmBookStore();
const today = computed(() => store.currentDate);

// Quick Composer state
const logDate = ref<string>(store.currentDate);
const personId = ref<string>('U-ME');
const projectId = ref<string>(store.scopedProject?.id ?? '');
const itemId = ref<string>('');
const meetingId = ref<string>('');
const meetingOccurrenceDate = ref<string>('');
const recurringOccurrenceDate = ref<string>('');
const hoursInput = ref<string>('');
const workCategory = ref<string>('');
const entryType = ref<WorklogEntryType | ''>('');
const moduleSelection = ref<string>('__INHERIT__');
const scopeSelection = ref<'__AUTO__' | ContractScope>('__AUTO__');
const note = ref<string>('');

// Period & preview state
const statPeriod = ref<StatPeriod>('week');
const filterPersonId = ref<string>('ALL');

// Inline editing state
const editingId = ref<string | null>(null);
const editDate = ref<string>('');
const editPersonId = ref<string>('U-ME');
const editProjectId = ref<string>('');
const editItemId = ref<string>('');
const editMeetingId = ref<string>('');
const editMeetingOccurrenceDate = ref<string>('');
const editRecurringOccurrenceDate = ref<string>('');
const editHoursInput = ref<string>('');
const editWorkCategory = ref<string>('');
const editEntryType = ref<WorklogEntryType | ''>('');
const editModuleSelection = ref<string>('__INHERIT__');
const editScopeSelection = ref<'__AUTO__' | ContractScope>('__AUTO__');
const editNote = ref<string>('');
let editModuleTouched = false;
let editAttributionBaseline: { id: string; itemId: string; meetingId: string; module: string;
  scope: '__AUTO__' | ContractScope; hoursInput: string } | null = null;

function entryTypeBadge(t?: WorklogEntryType): { label: string; tone: string } | null {
  if (t === 'actual') return { label: '实际', tone: 'ok' };
  if (t === 'planned') return { label: '计划', tone: 'violet' };
  if (t === 'prefill') return { label: '预填', tone: 'warn' };
  return null;
}

const weekRange = computed(() => getWeekRange(today.value));

const periodLabel = computed<string>(() => {
  return PERIOD_OPTIONS.find((p) => p.key === statPeriod.value)?.label ?? '本周';
});

const periodRangeHint = computed<string>(() => {
  if (statPeriod.value === 'day') return today.value;
  if (statPeriod.value === 'week') return `${weekRange.value.start} ~ ${weekRange.value.end}`;
  if (statPeriod.value === 'month') return `${today.value.slice(0, 7)} 全月`;
  return '全部历史';
});

watch(
  () => [store.scopedProject?.id, store.projects.map((p) => p.id).join(',')],
  () => {
    if (store.scopedProject) {
      projectId.value = store.scopedProject.id;
    } else if (projectId.value && !store.projects.some((p) => p.id === projectId.value)) {
      projectId.value = '';
    }
  }
);

const selectableItems = computed<WorkItem[]>(() => {
  if (!projectId.value) return store.workItems;
  return store.workItems.filter(
    (w) => w.projectId === projectId.value || w.relatedProjectIds.includes(projectId.value)
  );
});

const activeSelectableItems = computed<WorkItem[]>(() =>
  selectableItems.value.filter((w) => Boolean(w.recurrence) || (w.status !== '已完成' && w.status !== '已终止'))
);

const closedSelectableItems = computed<WorkItem[]>(() =>
  selectableItems.value.filter((w) => !w.recurrence && (w.status === '已完成' || w.status === '已终止'))
);

const editSelectableItems = computed<WorkItem[]>(() => {
  const base = !editProjectId.value
    ? store.workItems
    : store.workItems.filter(
        (w) => w.projectId === editProjectId.value || w.relatedProjectIds.includes(editProjectId.value)
      );
  if (editItemId.value && !base.some((w) => w.id === editItemId.value)) {
    const current = store.workItems.find((w) => w.id === editItemId.value);
    if (current) return [current, ...base];
  }
  return base;
});

const editActiveSelectableItems = computed<WorkItem[]>(() =>
  editSelectableItems.value.filter((w) => Boolean(w.recurrence) || (w.status !== '已完成' && w.status !== '已终止'))
);

const editClosedSelectableItems = computed<WorkItem[]>(() =>
  editSelectableItems.value.filter((w) => !w.recurrence && (w.status === '已完成' || w.status === '已终止'))
);

const selectableMeetings = computed(() => store.meetings.filter((meeting) => !projectId.value || meeting.projectId === projectId.value || (meeting.relatedProjectIds ?? []).includes(projectId.value)));
const editSelectableMeetings = computed(() => store.meetings.filter((meeting) => !editProjectId.value || meeting.projectId === editProjectId.value || (meeting.relatedProjectIds ?? []).includes(editProjectId.value) || meeting.id === editMeetingId.value));
const targetSelection = computed({
  get: () => meetingId.value ? `meeting:${meetingId.value}` : itemId.value,
  set: (value: string) => {
    meetingId.value = value.startsWith('meeting:') ? value.slice(8) : '';
    itemId.value = meetingId.value ? '' : value;
    recurringOccurrenceDate.value = '';
    meetingOccurrenceDate.value = '';
    const meeting = store.meetings.find((entry) => entry.id === meetingId.value);
    if (meeting?.recurrence) meetingOccurrenceDate.value = meetingOccurrences(meeting, logDate.value, logDate.value)[0]?.key ?? '';
  },
});
const editTargetSelection = computed({
  get: () => editMeetingId.value ? `meeting:${editMeetingId.value}` : editItemId.value,
  set: (value: string) => {
    const previousTarget = editMeetingId.value ? `meeting:${editMeetingId.value}` : editItemId.value;
    editMeetingId.value = value.startsWith('meeting:') ? value.slice(8) : '';
    editItemId.value = editMeetingId.value ? '' : value;
    if (value !== previousTarget && !editModuleTouched && editModuleSelection.value !== '__UNASSIGNED__') {
      editModuleSelection.value = '__INHERIT__';
    }
    editRecurringOccurrenceDate.value = '';
    editMeetingOccurrenceDate.value = '';
    const meeting = store.meetings.find((entry) => entry.id === editMeetingId.value);
    if (meeting?.projectId && !editProjectId.value) editProjectId.value = meeting.projectId;
    const item = store.workItems.find((entry) => entry.id === editItemId.value);
    if (item?.projectId && !editProjectId.value) editProjectId.value = item.projectId;
  },
});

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

const workItemById = computed<Map<string, WorkItem>>(() => {
  const map = new Map<string, WorkItem>();
  for (const w of store.workItems) map.set(w.id, w);
  return map;
});

const selectedTargetItem = computed<WorkItem | null>(() =>
  itemId.value ? workItemById.value.get(itemId.value) ?? null : null
);

const selectedTargetLatestActivity = computed(() =>
  selectedTargetItem.value
    ? resolveDisplayProgress(store.getItemLatestEffectiveActivity(selectedTargetItem.value, today.value), { allowStatusFallback: true })
    : null
);

const editTargetItem = computed<WorkItem | null>(() =>
  editItemId.value ? workItemById.value.get(editItemId.value) ?? null : null
);

const editTargetLatestActivity = computed(() =>
  editTargetItem.value
    ? resolveDisplayProgress(store.getItemLatestEffectiveActivity(editTargetItem.value, today.value), { allowStatusFallback: true })
    : null
);

function formatTargetActivityHint(latest: DisplayProgressSummary): string {
  return `最近推进（${latest.date.slice(5)}）：${displayMentionText(latest.text, store.people)}`;
}

function formatWorklogItemHover(item: WorkItem): string {
  const latest = resolveDisplayProgress(store.getItemLatestEffectiveActivity(item, today.value), { allowStatusFallback: true });
  if (!latest) return item.title;
  return `${item.title}\n最新 ${latest.date.slice(5)}：${displayMentionText(latest.text, store.people)}`;
}

function formatWorkItemOptionLabel(w: WorkItem, includeStatus = false): string {
  const typeTag = w.recurrence ? '周期任务' : w.type === '需求' ? '需求' : '任务';
  const attr = resolveItemAttribution(w, workItemById.value, store.contracts);
  const { module } = findContractAndModule(store.contracts, attr.contractId, attr.contractModuleId);
  const modTag = module ? (module.code ? `${module.code} ${module.name}` : module.name) : '未关联模块';
  const statusTag = includeStatus && !w.recurrence ? `[${w.status}] ` : '';
  return `[${typeTag}] ${w.id} · ${statusTag}${w.title.slice(0, 12)} (${modTag})`;
}

interface ModuleOptionGroup {
  contract: Contract;
  options: Array<{ id: string; label: string; scope: ContractScope }>;
}

function buildModuleOptionGroups(projId: string, selectedModId?: string): ModuleOptionGroup[] {
  const out: ModuleOptionGroup[] = [];
  for (const c of store.contracts) {
    const mods = c.modules ?? [];
    if (mods.length === 0) continue;
    const hasSelected = Boolean(selectedModId && mods.some((m) => m.id === selectedModId));
    if (projId && c.projectId !== projId && !hasSelected) continue;
    const sorted = [...mods].sort(
      (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.code.localeCompare(b.code)
    );
    const flat = flattenHierarchyTree(sorted, (m) => m.name);
    out.push({
      contract: c,
      options: flat.map(({ node, depth }) => {
        const indent = depth > 0 ? `${'　'.repeat(depth)}└ ` : '';
        const codePart = node.code ? `${node.code} ` : '';
        const scopePart = node.scope === 'in' ? '合同内' : '合同外';
        return {
          id: node.id,
          label: `${indent}${codePart}${node.name} [${scopePart}]`,
          scope: node.scope,
        };
      }),
    });
  }
  return out;
}

const composerModuleGroups = computed(() =>
  buildModuleOptionGroups(
    projectId.value,
    moduleSelection.value !== '__INHERIT__' && moduleSelection.value !== '__UNASSIGNED__'
      ? moduleSelection.value
      : undefined
  )
);

const editModuleGroups = computed(() =>
  buildModuleOptionGroups(
    editProjectId.value,
    editModuleSelection.value !== '__INHERIT__' && editModuleSelection.value !== '__UNASSIGNED__'
      ? editModuleSelection.value
      : undefined
  )
);

const composerInheritedAttr = computed(() => {
  if (!itemId.value) return null;
  const item = workItemById.value.get(itemId.value);
  if (!item) return null;
  const preview: Worklog = { id: '', date: '', personId: '', projectId: projectId.value,
    itemId: item.id, hours: null, note: '', attributionMode: 'inherit' };
  return resolveWorklogAttribution(preview, workItemById.value, store.contracts);
});

const composerInheritLabel = computed(() => {
  if (!itemId.value) return '自动跟随关联对象（当前会议未关联功能模块）';
  const attr = composerInheritedAttr.value;
  if (!attr || !attr.contractModuleId) return '自动跟随工作记录项目（当前未关联合同模块）';
  const { module } = findContractAndModule(store.contracts, attr.contractId, attr.contractModuleId);
  return module
    ? `自动继承任务归属（${module.code ? `${module.code} ` : ''}${module.name}）`
    : '自动跟随工作记录项目（当前未关联合同模块）';
});

const composerDefaultScope = computed<ContractScope>(() => {
  if (moduleSelection.value === '__UNASSIGNED__') return 'out';
  if (moduleSelection.value !== '__INHERIT__') {
    const { module } = findContractAndModule(store.contracts, undefined, moduleSelection.value);
    if (module) return module.scope;
  }
  return composerInheritedAttr.value?.contractScope ?? 'out';
});

const editInheritedAttr = computed(() => {
  const existing = store.worklogs.find((entry) => entry.id === editingId.value);
  const preserveSelection = Boolean(existing && editAttributionBaseline?.id === editingId.value &&
    editAttributionBaseline.module === '__INHERIT__' && editModuleSelection.value === '__INHERIT__' &&
    editAttributionBaseline.itemId === editItemId.value && editAttributionBaseline.meetingId === editMeetingId.value);
  const preview: Worklog = preserveSelection && existing
    ? { ...existing, projectId: editProjectId.value, itemId: editItemId.value }
    : { id: '', date: '', personId: '', projectId: editProjectId.value, itemId: editItemId.value,
        hours: null, note: '', attributionMode: 'inherit' };
  delete preview.contractScope;
  return resolveWorklogAttribution(preview, workItemById.value, store.contracts);
});

const editInheritLabel = computed(() => {
  const attr = editInheritedAttr.value;
  if (!attr.contractModuleId) {
    const contract = store.contracts.find((entry) => entry.id === attr.contractId);
    return contract ? `自动跟随（${contract.name}，未关联合同模块）` : '自动跟随工作记录项目（当前未关联合同模块）';
  }
  const { module } = findContractAndModule(store.contracts, attr.contractId, attr.contractModuleId);
  return module
    ? `自动继承任务归属（${module.code ? `${module.code} ` : ''}${module.name}）`
    : '自动跟随工作记录项目（当前未关联合同模块）';
});

const editDefaultScope = computed<ContractScope>(() => {
  if (editModuleSelection.value === '__UNASSIGNED__') return 'out';
  if (editModuleSelection.value !== '__INHERIT__') {
    const { module } = findContractAndModule(store.contracts, undefined, editModuleSelection.value);
    if (module) return module.scope;
  }
  return editInheritedAttr.value?.contractScope ?? 'out';
});

function getWorklogAttributionView(wl: Worklog): {
  scope: ContractScope;
  moduleLabel: string;
  hasModule: boolean;
} {
  const attr = resolveWorklogAttribution(wl, workItemById.value, store.contracts);
  const { module } = findContractAndModule(store.contracts, attr.contractId, attr.contractModuleId);
  return {
    scope: attr.contractScope,
    moduleLabel: module ? `${module.code ? `${module.code} ` : ''}${module.name}` : '未关联合同模块',
    hasModule: Boolean(module),
  };
}

watch(projectId, () => {
  if (itemId.value && !selectableItems.value.some((w) => w.id === itemId.value)) {
    itemId.value = '';
  }
  if (meetingId.value && !selectableMeetings.value.some((meeting) => meeting.id === meetingId.value)) meetingId.value = '';
});

watch(
  () => store.internalActivePeople.map((p) => p.id).join(','),
  () => {
    if (!personId.value || !store.internalActivePeople.some((p) => p.id === personId.value)) {
      personId.value =
        store.internalActivePeople.find((p) => p.id === 'U-ME')?.id ??
        store.internalActivePeople[0]?.id ??
        'U-ME';
    }
  },
  { immediate: true }
);

const composerArchivedProject = computed(() => {
  if (!projectId.value) return null;
  const found = store.getProject(projectId.value);
  return found?.archived ? found : null;
});

const editingWorklog = computed<Worklog | null>(() =>
  editingId.value ? store.worklogs.find((w) => w.id === editingId.value) ?? null : null
);

const editPersonOptions = computed(() => {
  const internalActiveIds = new Set(store.internalActivePeople.map((p) => p.id));
  const opts = store.internalActivePeople.map((p) => ({ id: p.id, label: p.name }));
  const extraIds = new Set<string>();
  if (editingWorklog.value?.personId && !internalActiveIds.has(editingWorklog.value.personId)) {
    extraIds.add(editingWorklog.value.personId);
  }
  if (editPersonId.value && !internalActiveIds.has(editPersonId.value)) {
    extraIds.add(editPersonId.value);
  }
  for (const pid of extraIds) {
    const found = store.people.find((p) => p.id === pid);
    if (found) {
      const tags: string[] = [];
      if (found.archived) tags.push('已停用');
      if (found.external) tags.push('外部');
      opts.push({
        id: found.id,
        label: tags.length > 0 ? `${found.name} (${tags.join('·')})` : found.name,
      });
    }
  }
  return opts;
});

const editProjectOptions = computed(() => {
  const activeIds = new Set(store.activeProjects.map((p) => p.id));
  const opts = store.activeProjects.map((p) => ({ id: p.id, label: p.name }));
  const extraIds = new Set<string>();
  if (editingWorklog.value?.projectId && !activeIds.has(editingWorklog.value.projectId)) {
    extraIds.add(editingWorklog.value.projectId);
  }
  if (editProjectId.value && !activeIds.has(editProjectId.value)) {
    extraIds.add(editProjectId.value);
  }
  for (const projId of extraIds) {
    const found = store.projects.find((p) => p.id === projId);
    if (found) {
      opts.push({ id: found.id, label: `${found.name} (已归档)` });
    }
  }
  return opts;
});

function parseOptionalHours(rawVal: string): { valid: boolean; value: number | null } {
  const trimmed = String(rawVal ?? '').trim();
  if (!trimmed) return { valid: true, value: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0 || num > 24) {
    return { valid: false, value: null };
  }
  return { valid: true, value: num };
}

function matchesPeriod(dateStr: string, period: StatPeriod, refDate: string): boolean {
  const date = String(dateStr ?? '');
  if (period === 'all') return true;
  if (period === 'day') return date === refDate;
  if (period === 'week') return isDateInWeek(date, refDate);
  if (period === 'month') return date.slice(0, 7) === refDate.slice(0, 7);
  return true;
}

const scopedLogs = computed<Worklog[]>(() => {
  const pid = store.activeTab.projectId;
  if (!pid) return store.worklogs;
  return store.worklogs.filter((wl) => wl.projectId === pid);
});

const historyFilterPersonOptions = computed<Array<{ id: string; label: string }>>(() => {
  const seen = new Set<string>();
  const opts: Array<{ id: string; label: string }> = [];
  for (const p of store.internalActivePeople) {
    seen.add(p.id);
    opts.push({ id: p.id, label: p.name });
  }
  for (const wl of scopedLogs.value) {
    if (!wl.personId || seen.has(wl.personId)) continue;
    seen.add(wl.personId);
    const p = store.people.find((item) => item.id === wl.personId);
    if (p) {
      const tags: string[] = [];
      if (p.archived) tags.push('已停用');
      if (p.external) tags.push('外部');
      opts.push({
        id: p.id,
        label: tags.length > 0 ? `${p.name} (${tags.join('·')})` : p.name,
      });
    } else {
      opts.push({ id: wl.personId, label: wl.personId });
    }
  }
  return opts;
});

watch(historyFilterPersonOptions, (opts) => {
  if (filterPersonId.value !== 'ALL' && !opts.some((o) => o.id === filterPersonId.value)) {
    filterPersonId.value = 'ALL';
  }
});

const visibleLogs = computed<Worklog[]>(() => {
  return scopedLogs.value.filter((wl) => {
    if (!matchesPeriod(wl.date, statPeriod.value, today.value)) return false;
    if (filterPersonId.value !== 'ALL' && wl.personId !== filterPersonId.value) return false;
    return true;
  }).sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
});

const visibleTotalHours = computed<number>(() =>
  visibleLogs.value.filter((wl) => !isPlannedWorklog(wl)).reduce((sum, wl) => sum + (wl.hours ?? 0), 0)
);
const visiblePlannedHours = computed<number>(() => visibleLogs.value.filter(isPlannedWorklog).reduce((sum, wl) => sum + (wl.hours ?? 0), 0));

const visiblePendingCount = computed<number>(() =>
  visibleLogs.value.filter((wl) => wl.hours === null).length
);

const todayMyHours = computed<number>(() => {
  return store.worklogs
    .filter((wl) => wl.personId === 'U-ME' && wl.date === today.value && !isPlannedWorklog(wl))
    .reduce((sum, x) => sum + (x.hours ?? 0), 0);
});

function dateBadge(dateStr: string): { label: string; tone: string } {
  if (!dateStr) return { label: '未设置日期', tone: 'slate' };
  const cur = today.value;
  if (dateStr === cur) return { label: '今日', tone: 'ok' };
  if (dateStr > cur) return { label: '未来', tone: 'violet' };
  if (isDateInWeek(dateStr, cur)) return { label: '本周', tone: 'accent' };
  return { label: '历史', tone: 'slate' };
}

interface ProjectHourRow {
  key: string;
  name: string;
  hours: number;
  pendingCount: number;
  color: string;
  percent: number;
}

const byProjectRows = computed<ProjectHourRow[]>(() => {
  const map: Record<string, { hours: number; pendingCount: number }> = {};
  visibleLogs.value.forEach((wl) => {
    if (isPlannedWorklog(wl)) return;
    const key = wl.projectId || 'COMMON';
    if (!map[key]) map[key] = { hours: 0, pendingCount: 0 };
    if (wl.hours === null) {
      map[key].pendingCount += 1;
    } else {
      map[key].hours += wl.hours;
    }
  });
  const maxHours = Math.max(
    store.hoursPerDay * 2,
    ...Object.values(map).map((x) => x.hours),
    1
  );
  return Object.entries(map)
    .sort((a, b) => b[1].hours - a[1].hours || b[1].pendingCount - a[1].pendingCount)
    .map(([pid, stats]) => {
      const proj = pid === 'COMMON' ? null : store.getProject(pid);
      return {
        key: pid,
        name: proj ? proj.name : '日常项目管理与协同',
        hours: stats.hours,
        pendingCount: stats.pendingCount,
        color: proj ? proj.color : 'var(--accent)',
        percent: Math.min(100, Math.round((stats.hours / maxHours) * 100)),
      };
    });
});

const composerHoursCheck = computed(() => parseOptionalHours(hoursInput.value));
const composerRecurringItem = computed(() => store.workItems.find((item) => item.id === itemId.value && item.recurrence));
const editRecurringItem = computed(() => store.workItems.find((item) => item.id === editItemId.value && item.recurrence));

const canSubmit = computed<boolean>(
  () => note.value.trim().length > 0 && Boolean(itemId.value || meetingId.value) && composerHoursCheck.value.valid &&
    (!store.meetings.find((meeting) => meeting.id === meetingId.value)?.recurrence || Boolean(meetingOccurrenceDate.value)) &&
    (!composerRecurringItem.value || Boolean(recurringOccurrenceDate.value))
);

function onHoursInput(event: Event): void {
  hoursInput.value = (event.target as HTMLInputElement).value;
}

function onEditHoursInput(event: Event): void {
  editHoursInput.value = (event.target as HTMLInputElement).value;
}

function submitWorklog(): void {
  const cleanNote = note.value.trim();
  if (!canSubmit.value || !cleanNote) return;
  const effectiveProjId =
    projectId.value ||
    (itemId.value ? store.workItems.find((w) => w.id === itemId.value)?.projectId || '' : '') ||
    (meetingId.value ? store.meetings.find((meeting) => meeting.id === meetingId.value)?.projectId || '' : '');

  const attributionMode: WorklogAttributionMode =
    moduleSelection.value === '__UNASSIGNED__'
      ? 'unassigned'
      : moduleSelection.value === '__INHERIT__'
        ? 'inherit'
        : 'custom';

  let explicitContractId: string | undefined;
  let explicitModuleId: string | undefined;
  if (attributionMode === 'unassigned') {
    explicitContractId = '';
    explicitModuleId = '';
  } else if (attributionMode === 'custom') {
    const { contract } = findContractAndModule(store.contracts, undefined, moduleSelection.value);
    explicitContractId = contract?.id ?? '';
    explicitModuleId = moduleSelection.value;
  }

  const added = store.addWorklog(
    effectiveProjId,
    itemId.value,
    composerHoursCheck.value.value,
    cleanNote,
    logDate.value || store.currentDate,
    personId.value || 'U-ME',
    true,
    {
      workCategory: workCategory.value || undefined,
      entryType: entryType.value || undefined,
      attributionMode,
      ...(meetingId.value ? { meetingId: meetingId.value } : {}),
      ...(meetingOccurrenceDate.value ? { meetingOccurrenceDate: meetingOccurrenceDate.value } : {}),
      ...(composerRecurringItem.value ? { recurringOccurrenceDate: recurringOccurrenceDate.value } : {}),
      ...(explicitContractId !== undefined ? { contractId: explicitContractId } : {}),
      ...(explicitModuleId !== undefined ? { contractModuleId: explicitModuleId } : {}),
      ...(scopeSelection.value !== '__AUTO__' ? { contractScope: scopeSelection.value } : {}),
    }
  );
  if (!added) return;
  note.value = '';
  hoursInput.value = '';
  moduleSelection.value = '__INHERIT__';
  scopeSelection.value = '__AUTO__';
  // Keep last selected workCategory for effortless consecutive logging!
}

function startEdit(wl: Worklog): void {
  editModuleTouched = false;
  editingId.value = wl.id;
  editDate.value = wl.date;
  editPersonId.value = wl.personId;
  editProjectId.value = wl.projectId;
  editItemId.value = wl.itemId;
  editMeetingId.value = wl.meetingId ?? '';
  editMeetingOccurrenceDate.value = wl.meetingOccurrenceDate ?? '';
  editRecurringOccurrenceDate.value = wl.recurringOccurrenceDate ?? '';
  editHoursInput.value = wl.hours !== null ? String(wl.hours) : '';
  editWorkCategory.value = wl.workCategory ?? '';
  editEntryType.value = wl.entryType ?? '';
  editNote.value = wl.note;

  if (wl.attributionMode === 'unassigned') {
    editModuleSelection.value = '__UNASSIGNED__';
  } else if (wl.attributionMode !== 'custom') {
    editModuleSelection.value = '__INHERIT__';
  } else if (wl.contractModuleId) {
    editModuleSelection.value = wl.contractModuleId;
  } else {
    editModuleSelection.value = '__INHERIT__';
  }

  // An existing in/out value may have been explicitly selected. Preserve it
  // even if it happens to equal today's inherited scope.
  if (wl.contractScope === 'in' || wl.contractScope === 'out') {
    editScopeSelection.value = wl.contractScope;
  } else {
    editScopeSelection.value = '__AUTO__';
  }
  editAttributionBaseline = { id: wl.id, itemId: editItemId.value, meetingId: editMeetingId.value,
    module: editModuleSelection.value, scope: editScopeSelection.value, hoursInput: editHoursInput.value };
}

function cancelEdit(): void {
  editingId.value = null;
  editAttributionBaseline = null;
}

const editHoursCheck = computed(() => parseOptionalHours(editHoursInput.value));

function saveEdit(worklogId: string): void {
  const cleanNote = editNote.value.trim();
  if (!cleanNote) {
    store.pushToast('工作内容说明不能为空', 'warn');
    return;
  }
  const hoursChanged = editAttributionBaseline?.hoursInput !== editHoursInput.value;
  if (!editHoursCheck.value.valid) {
    store.pushToast('工时须留空或填写 0 ~ 24 之间的正数', 'warn');
    return;
  }
  const existing = store.worklogs.find((wl) => wl.id === worklogId);
  const selectedItem = editItemId.value
    ? store.workItems.find((item) => item.id === editItemId.value)
    : undefined;
  const selectedMeeting = store.meetings.find((meeting) => meeting.id === editMeetingId.value);
  const effectiveEditProjectId = editProjectId.value || selectedItem?.projectId || selectedMeeting?.projectId || '';
  if (
    existing && selectedItem && effectiveEditProjectId &&
    (existing.projectId !== effectiveEditProjectId || existing.itemId !== editItemId.value) &&
    selectedItem.projectId !== effectiveEditProjectId &&
    !selectedItem.relatedProjectIds.includes(effectiveEditProjectId)
  ) {
    store.pushToast('所选事项未关联该项目，请选择该项目的事项或先解除事项关联', 'warn');
    return;
  }

  const attributionMode: WorklogAttributionMode =
    editModuleSelection.value === '__UNASSIGNED__'
      ? 'unassigned'
      : editModuleSelection.value === '__INHERIT__'
        ? 'inherit'
        : 'custom';

  let nextContractId = '';
  let nextModuleId = '';
  if (attributionMode === 'custom') {
    const { contract } = findContractAndModule(store.contracts, undefined, editModuleSelection.value);
    nextContractId = contract?.id ?? '';
    nextModuleId = editModuleSelection.value;
  }

  // Preserve the current attribution while editing unrelated fields.
  // A scope-only edit must not rewrite the selected contract or module.
  const preserveAttribution = Boolean(
    existing && editAttributionBaseline?.id === worklogId &&
    editItemId.value === editAttributionBaseline.itemId && editMeetingId.value === editAttributionBaseline.meetingId &&
    editModuleSelection.value === editAttributionBaseline.module
  );
  const scopeChanged = editAttributionBaseline?.scope !== editScopeSelection.value;
  const updated = store.updateWorklog(worklogId, {
    ...(editDate.value !== existing?.date ? { date: editDate.value || store.currentDate } : {}),
    ...(editPersonId.value !== existing?.personId ? { personId: editPersonId.value || 'U-ME' } : {}),
    ...(editProjectId.value !== existing?.projectId ? { projectId: effectiveEditProjectId } : {}),
    itemId: editItemId.value,
    meetingId: editMeetingId.value,
    ...(editMeetingOccurrenceDate.value !== (existing?.meetingOccurrenceDate ?? '') ? { meetingOccurrenceDate: editMeetingOccurrenceDate.value } : {}),
    ...(editRecurringOccurrenceDate.value !== (existing?.recurringOccurrenceDate ?? '') ? { recurringOccurrenceDate: editRecurringOccurrenceDate.value } : {}),
    ...(!preserveAttribution ? {
      attributionMode,
      contractId: nextContractId,
      contractModuleId: nextModuleId,
      ...(editScopeSelection.value !== '__AUTO__'
        ? { contractScope: editScopeSelection.value }
        : { clearContractScope: true }),
    } : scopeChanged
      ? (editScopeSelection.value === '__AUTO__'
          ? { clearContractScope: true }
          : { contractScope: editScopeSelection.value })
      : {}),
    ...(hoursChanged ? { hours: editHoursCheck.value.value } : {}),
    workCategory: editWorkCategory.value,
    entryType: editEntryType.value,
    note: cleanNote,
  });
  if (updated) {
    editingId.value = null;
    editAttributionBaseline = null;
  }
}

function removeWorklog(wl: Worklog): void {
  const projName = wl.projectId ? store.getProject(wl.projectId)?.name ?? wl.projectId : '日常跨项目协调';
  const hrsLabel = wl.hours !== null ? `${wl.hours.toFixed(1)}h` : '待补工时';
  store.openConfirmDialog({
    title: '确认删除工作记录',
    message: `确定要删除 ${wl.date} · ${store.getPerson(wl.personId).name}（${projName} · ${hrsLabel}）的工作记录「${wl.note}」吗？删除后将同步重算项目已用人天。`,
    confirmText: '确认删除',
    danger: true,
    onConfirm: () => {
      if (editingId.value === wl.id) editingId.value = null;
      store.deleteWorklog(wl.id);
    },
  });
}

</script>

<template>
  <div>
    <!-- View Header -->
    <div class="view-header">
      <div>
        <div class="view-title-row">
          <h1 class="view-title">工作记录与工时</h1>
          <span class="pill ok tabular">
            今日本人已登记工时 {{ todayMyHours.toFixed(1) }}h ({{ store.hoursToManDays(todayMyHours).toFixed(2) }}人天 · 按 {{ store.hoursPerDay }}h/人天)
          </span>
        </div>
        <p class="view-subtitle">
          支持任意日期和代填，关联需求、任务或会议；实际与计划工时分别统计。
        </p>
      </div>
      <div class="view-toolbar"><button type="button" class="btn-secondary" @click="store.navigate('reports')">查看工作报告与历史快照</button></div>
    </div>

    <!-- Vertical Worklog Stack: Composer -> Full-width Table -> Summary & Snapshots -->
    <div class="worklog-stack">
      <!-- Top: Quick Worklog Composer: Arbitrary Date + Any Person + Optional Hours -->
      <form class="panel-card worklog-card" @submit.prevent="submitWorklog">
        <div class="panel-head">
          <div class="panel-title">
            登记工作与工时
          </div>
          <span class="worklog-rate-hint">
            折算口径：按 {{ store.hoursPerDay }}h/人天
          </span>
        </div>
        <div class="panel-body padded worklog-composer-row">
          <input
            v-model="logDate"
            type="date"
            class="mini-input mono tabular worklog-date-input"
            aria-label="工作日期"
            title="支持任意过去、今天或未来日期"
          />

          <select
            v-model="personId"
            class="mini-select worklog-person-select"
            aria-label="执行人"
          >
            <option v-for="person in store.internalActivePeople" :key="person.id" :value="person.id">
              {{ person.name }}
            </option>
          </select>


          <select
            v-model="targetSelection"
            class="mini-select worklog-target-select"
            aria-label="关联事项或会议"
          >
            <option value="">请选择需求、任务或会议</option>
            <optgroup v-if="activeSelectableItems.length > 0" label="需求、任务与周期任务">
              <option v-for="w in activeSelectableItems" :key="w.id" :value="w.id">
                {{ formatWorkItemOptionLabel(w) }}
              </option>
            </optgroup>
            <optgroup
              v-if="closedSelectableItems.length > 0"
              label="已完成 / 已终止（可补录历史工时）"
            >
              <option v-for="w in closedSelectableItems" :key="w.id" :value="w.id">
                {{ formatWorkItemOptionLabel(w, true) }}
              </option>
            </optgroup>
            <optgroup v-if="selectableMeetings.length" label="会议">
              <option v-for="meeting in selectableMeetings" :key="meeting.id" :value="`meeting:${meeting.id}`">{{ meeting.date.slice(0, 10) }} · {{ meeting.title }}{{ meeting.recurrence ? '（系列）' : '' }}</option>
            </optgroup>
          </select>
          <input v-if="meetingId && store.meetings.find((meeting) => meeting.id === meetingId)?.recurrence" v-model="meetingOccurrenceDate" type="date" class="mini-input" aria-label="会议场次日期" title="填写该场会议的原始日期" />
          <span v-if="meetingId && store.meetings.find((meeting) => meeting.id === meetingId)?.recurrence" class="worklog-helper-hint">请选择该系列的场次原始日期</span>
          <RecurringOccurrenceInput v-if="composerRecurringItem" v-model="recurringOccurrenceDate" :item="composerRecurringItem" :anchor-date="logDate" label="工作期次" />


          <div class="worklog-hours-wrap">
            <input
              :value="hoursInput"
              type="number"
              class="mini-input tabular worklog-hours-input"
              step="0.5"
              placeholder="可空/补填"
              aria-label="投入工时（可选）"
              @input="onHoursInput"
            />
            <span class="worklog-hours-unit">h</span>
          </div>

          <div class="worklog-note-wrap">
            <MentionEditor v-model="note" compact rows="1" class="mini-input" placeholder="做了什么具体推进？支持 @人员..." aria-label="工作内容" @keydown.enter.exact.prevent="submitWorklog" />
          </div>

          <button type="submit" class="btn-primary" :disabled="!canSubmit">
            {{ hoursInput.trim() ? '记入工时' : '保存工作记录' }}
          </button>
          <div
            v-if="selectedTargetItem && selectedTargetLatestActivity"
            class="worklog-target-activity-hint"
            :title="formatTargetActivityHint(selectedTargetLatestActivity)"
          >
            <span class="worklog-target-activity-label">最近推进（{{ selectedTargetLatestActivity.date.slice(5) }}）：</span>
            <span>{{ displayMentionText(selectedTargetLatestActivity.text, store.people) }}</span>
          </div>
          <details class="worklog-more">
            <summary>更多选项：项目、合同、类别与性质</summary>
            <div class="worklog-more-row">
          <select
            v-model="projectId"
            class="mini-select worklog-project-select"
            aria-label="归属项目"
          >
            <option value="">自动跟随关联对象的项目</option>
            <option v-for="p in store.activeProjects" :key="p.id" :value="p.id">
              {{ p.name }}
            </option>
            <option v-if="composerArchivedProject" :value="composerArchivedProject.id">
              {{ composerArchivedProject.name }} (已归档)
            </option>
          </select>
          <select
            v-model="moduleSelection"
            class="mini-select worklog-module-select"
            aria-label="所属合同功能模块"
            title="默认自动继承所选需求/任务的模块归属；可明确不关联合同模块或指定具体功能模块"
          >
            <option value="__INHERIT__">{{ composerInheritLabel }}</option>
            <option value="__UNASSIGNED__">
              明确不关联合同模块（单独归入未关联工作）
            </option>
            <optgroup
              v-for="grp in composerModuleGroups"
              :key="grp.contract.id"
              :label="`${grp.contract.name} (${grp.contract.code})`"
            >
              <option v-for="opt in grp.options" :key="opt.id" :value="opt.id">
                {{ opt.label }}
              </option>
            </optgroup>
          </select>

          <select
            v-model="scopeSelection"
            class="mini-select worklog-scope-select"
            aria-label="合同范围"
            title="统计归属范围：默认跟随任务或模块判定，可手工覆写为合同内/合同外"
          >
            <option value="__AUTO__">
              默认跟随（{{ composerDefaultScope === 'in' ? '合同内' : '合同外' }}）
            </option>
            <option value="in">合同内</option>
            <option value="out">合同外</option>
          </select>

          <select
            v-model="workCategory"
            class="mini-select worklog-category-select"
            aria-label="工作类别（可选）"
            title="可选工作类别（用于按活动维度统计，默认继承上次选择）"
          >
            <option value="">类别：未分类</option>
            <option v-for="cat in store.allWorkCategories" :key="cat" :value="cat">
              {{ cat }}
            </option>
          </select>

          <select
            v-model="entryType"
            class="mini-select worklog-entry-type-select"
            aria-label="记录性质（可选）"
            title="可选标记为实际、计划或预填（留空不自动猜测）"
          >
            <option value="">性质：未标</option>
            <option value="actual">实际投入</option>
            <option value="planned">计划排期</option>
            <option value="prefill">预填记录</option>
          </select>
            </div>
          </details>
        </div>
      </form>

      <!-- Middle: Full-width Worklogs Table with Day/Week/Month/All Filter & Inline Edit/Delete -->
      <div class="panel-card worklog-card">
        <div class="panel-head">
          <div class="worklog-filter-cluster">
            <div class="panel-title">工作流水明细 ({{ visibleLogs.length }} 条)</div>
            <div class="seg-group" role="tablist" aria-label="统计周期切换">
              <button
                v-for="opt in PERIOD_OPTIONS"
                :key="opt.key"
                type="button"
                class="seg-btn"
                :class="{ active: statPeriod === opt.key }"
                @click="statPeriod = opt.key"
              >
                {{ opt.label }}
              </button>
            </div>
            <select
              v-model="filterPersonId"
              class="mini-select worklog-filter-person-select"
              aria-label="按人员筛选历史流水"
            >
              <option value="ALL">全部人员（含历史）</option>
              <option v-for="opt in historyFilterPersonOptions" :key="opt.id" :value="opt.id">
                {{ opt.label }}
              </option>
            </select>
          </div>
          <span class="mono tabular worklog-summary-stats">
            {{ periodLabel }}实际工时 <strong>{{ visibleTotalHours.toFixed(1) }}h</strong> · 计划 {{ visiblePlannedHours.toFixed(1) }}h ·
            {{ store.hoursToManDays(visibleTotalHours).toFixed(2) }} 人天（按 {{ store.hoursPerDay }}h/人天）
            <span v-if="visiblePendingCount > 0" class="pill warn worklog-pending-pill">
              {{ visiblePendingCount }} 条待补工时
            </span>
          </span>
        </div>

        <div class="dense-table-wrap">
          <table class="dense-table">
            <thead>
              <tr>
                <th class="col-nowrap">日期</th>
                <th class="col-nowrap">执行人</th>
                <th class="col-nowrap">归属项目 / 事项 / 合同模块</th>
                <th class="cell-wrap">工作内容说明</th>
                <th class="col-nowrap">已登记工时</th>
                <th class="col-nowrap col-actions">操作</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="(wl, index) in visibleLogs" :key="wl.id">
                <tr v-if="index === 0 || visibleLogs[index - 1].date !== wl.date" class="worklog-date-heading">
                  <th colspan="6" scope="rowgroup">{{ wl.date || '未设置日期' }}<template v-if="wl.date"> · {{ dateBadge(wl.date).label }}</template></th>
                </tr>
              <tr class="worklog-table-row" :class="{ 'worklog-editing-row': editingId === wl.id }">
                <!-- Inline Edit Mode -->
                <template v-if="editingId === wl.id">
                  <td class="col-nowrap">
                    <input
                      v-model="editDate"
                      type="date"
                      class="mini-input mono tabular worklog-edit-ctrl worklog-edit-date"
                      aria-label="编辑日期"
                    />
                  </td>
                  <td class="col-nowrap">
                    <select
                      v-model="editPersonId"
                      class="mini-select worklog-edit-ctrl worklog-edit-person"
                      aria-label="编辑执行人"
                    >
                      <option v-for="p in editPersonOptions" :key="p.id" :value="p.id">
                        {{ p.label }}
                      </option>
                    </select>
                  </td>
                  <td class="cell-wrap-sm">
                    <div class="worklog-edit-attribution">
                      <select
                        v-model="editProjectId"
                        class="mini-select worklog-edit-ctrl worklog-edit-full"
                        aria-label="编辑归属项目"
                      >
                        <option value="">日常跨项目协调</option>
                        <option v-for="p in editProjectOptions" :key="p.id" :value="p.id">
                          {{ p.label }}
                        </option>
                      </select>
                      <select
                        v-model="editTargetSelection"
                        class="mini-select worklog-edit-ctrl worklog-edit-full"
                        aria-label="编辑关联事项或会议"
                      >
                        <option value="">无关联（历史记录）</option>
                        <option v-if="editItemId && !store.workItems.some((item) => item.id === editItemId)" :value="editItemId">{{ editItemId }}（已删除）</option>
                        <option v-if="editMeetingId && !store.meetings.some((meeting) => meeting.id === editMeetingId)" :value="`meeting:${editMeetingId}`">{{ editingWorklog?.meetingTitle || editMeetingId }}（已删除）</option>
                        <optgroup v-if="editActiveSelectableItems.length > 0" label="需求、任务与周期任务">
                          <option v-for="w in editActiveSelectableItems" :key="w.id" :value="w.id">
                            {{ formatWorkItemOptionLabel(w) }}
                          </option>
                        </optgroup>
                        <optgroup
                          v-if="editClosedSelectableItems.length > 0"
                          label="已完成 / 已终止（可补录历史工时）"
                        >
                          <option v-for="w in editClosedSelectableItems" :key="w.id" :value="w.id">
                            {{ formatWorkItemOptionLabel(w, true) }}
                          </option>
                        </optgroup>
                        <optgroup v-if="editSelectableMeetings.length" label="会议">
                          <option v-for="meeting in editSelectableMeetings" :key="meeting.id" :value="`meeting:${meeting.id}`">{{ meeting.date.slice(0, 10) }} · {{ meeting.title }}{{ meeting.recurrence ? '（系列）' : '' }}</option>
                        </optgroup>
                      </select>
                      <input v-if="editMeetingId && store.meetings.find((meeting) => meeting.id === editMeetingId)?.recurrence" v-model="editMeetingOccurrenceDate" type="date" class="mini-input worklog-edit-ctrl worklog-edit-full" aria-label="编辑会议场次日期" />
                      <RecurringOccurrenceInput v-if="editRecurringItem" v-model="editRecurringOccurrenceDate" :item="editRecurringItem" :anchor-date="editDate" label="编辑工作期次" />
                      <div
                        v-if="editTargetItem && editTargetLatestActivity"
                        class="worklog-target-activity-hint worklog-target-activity-hint--edit"
                        :title="formatTargetActivityHint(editTargetLatestActivity)"
                      >
                        <span class="worklog-target-activity-label">最近推进（{{ editTargetLatestActivity.date.slice(5) }}）：</span>
                        <span>{{ displayMentionText(editTargetLatestActivity.text, store.people) }}</span>
                      </div>
                      <div class="worklog-edit-subrow">
                        <select
                          v-model="editModuleSelection"
                          @change="editModuleTouched = true"
                          class="mini-select worklog-edit-ctrl worklog-edit-module"
                          aria-label="编辑所属合同功能模块"
                        >
                          <option value="__INHERIT__">{{ editInheritLabel }}</option>
                          <option value="__UNASSIGNED__">
                            明确不关联合同模块（单独归入未关联工作）
                          </option>
                          <optgroup
                            v-for="grp in editModuleGroups"
                            :key="grp.contract.id"
                            :label="`${grp.contract.name} (${grp.contract.code})`"
                          >
                            <option v-for="opt in grp.options" :key="opt.id" :value="opt.id">
                              {{ opt.label }}
                            </option>
                          </optgroup>
                        </select>
                        <select
                          v-model="editScopeSelection"
                          class="mini-select worklog-edit-ctrl worklog-edit-scope"
                          aria-label="编辑合同范围"
                        >
                          <option value="__AUTO__">
                            默认跟随（{{ editDefaultScope === 'in' ? '合同内' : '合同外' }}）
                          </option>
                          <option value="in">合同内</option>
                          <option value="out">合同外</option>
                        </select>
                      </div>
                    </div>
                  </td>
                  <td class="cell-wrap">
                    <div class="worklog-edit-note-col">
                      <MentionEditor
                        v-model="editNote"
                        :rows="2"
                        class="mini-input worklog-edit-note"
                        aria-label="编辑工作内容"
                        @keydown.enter.exact.prevent="saveEdit(wl.id)"
                        @keydown.esc.prevent="cancelEdit"
                      />
                      <div class="worklog-edit-subrow">
                        <select
                          v-model="editWorkCategory"
                          class="mini-select worklog-edit-ctrl-sm worklog-edit-category"
                          aria-label="编辑工作类别"
                        >
                          <option value="">未分类</option>
                          <option v-for="cat in store.allWorkCategories" :key="cat" :value="cat">
                            {{ cat }}
                          </option>
                        </select>
                        <select
                          v-model="editEntryType"
                          class="mini-select worklog-edit-ctrl-sm worklog-edit-entry-type"
                          aria-label="编辑记录性质"
                        >
                          <option value="">性质未标</option>
                          <option value="actual">实际</option>
                          <option value="planned">计划</option>
                          <option value="prefill">预填</option>
                        </select>
                      </div>
                    </div>
                  </td>
                  <td class="col-nowrap">
                    <input
                      :value="editHoursInput"
                      type="number"
                      class="mini-input tabular worklog-edit-ctrl worklog-edit-hours"
                      step="0.5"
                      placeholder="留空待补"
                      aria-label="编辑工时"
                      @input="onEditHoursInput"
                      @keydown.enter.prevent="saveEdit(wl.id)"
                    />
                  </td>
                  <td class="col-nowrap col-actions">
                    <div class="row-icon-actions">
                      <button
                        type="button"
                        class="row-icon-btn active"
                        title="保存修改"
                        @click="saveEdit(wl.id)"
                      >
                        <Check :size="13" />
                      </button>
                      <button
                        type="button"
                        class="row-icon-btn"
                        title="取消编辑"
                        @click="cancelEdit"
                      >
                        <X :size="13" />
                      </button>
                    </div>
                  </td>
                </template>

                <!-- Normal Display Mode -->
                <template v-else>
                  <td class="mono tabular col-nowrap worklog-date-cell">
                    <span>{{ wl.date || '未设置日期' }}</span>
                    <span
                      class="pill pill-square worklog-inline-pill"
                      :class="dateBadge(wl.date).tone"
                    >
                      {{ dateBadge(wl.date).label }}
                    </span>
                  </td>
                  <td class="col-nowrap">
                    <span
                      class="mention-tag"
                      @click="store.openInspector('person', wl.personId)"
                    >
                      {{ store.getPerson(wl.personId).name.split(' ')[0] }}
                    </span>
                  </td>
                  <td>
                    <div class="worklog-attr-stack">
                      <div class="worklog-attr-row">
                        <span
                          v-if="wl.projectId && store.getProject(wl.projectId)"
                          class="pill slate pill-square"
                        >
                          {{ store.getProject(wl.projectId)?.name }}
                        </span>
                        <span v-else class="pill accent pill-square">跨项目日常管理</span>
                        <span
                          v-if="wl.itemId"
                          class="item-ref-tag"
                          @click="store.openInspector('item', wl.itemId)"
                        >
                          {{ wl.itemId }}
                        </span>
                        <span
                          v-if="wl.itemId && workItemById.get(wl.itemId)"
                          class="worklog-item-title"
                          :title="formatWorklogItemHover(workItemById.get(wl.itemId)!)"
                        >
                          {{ workItemById.get(wl.itemId)!.title }}
                        </span>
                        <span v-else-if="wl.itemId && wl.itemTitle" class="pill slate pill-square">
                          {{ wl.itemTitle }}（已删除）
                        </span>
                        <span v-else-if="!wl.itemId && wl.itemTitle" class="pill slate pill-square">
                          {{ wl.itemTitle }}（已删除）
                        </span>
                        <template v-if="wl.meetingId || wl.meetingTitle">
                          <button v-if="meetingLogInfo(wl).target" type="button" class="item-ref-tag" @click="openMeetingLog(wl)">会议 · {{ meetingLogInfo(wl).title }}</button>
                          <span v-else class="pill slate pill-square">会议 · {{ meetingLogInfo(wl).title }}（已删除）</span>
                          <span class="mono worklog-meta-note">{{ meetingLogInfo(wl).dateLabel }}<template v-if="meetingLogInfo(wl).date"> {{ meetingLogInfo(wl).date }}</template></span>
                        </template>
                      </div>
                      <div class="worklog-attr-subrow">
                        <span
                          class="pill pill-square pill-mini"
                          :class="getWorklogAttributionView(wl).scope === 'in' ? 'ok' : 'warn'"
                        >
                          {{ getWorklogAttributionView(wl).scope === 'in' ? '合同内' : '合同外' }}
                        </span>
                        <span
                          class="pill slate pill-square pill-mini"
                          :class="{ 'is-muted': !getWorklogAttributionView(wl).hasModule }"
                        >
                          {{ getWorklogAttributionView(wl).moduleLabel }}
                        </span>
                      </div>
                    </div>
                  </td>
                  <td class="cell-wrap">
                    <div class="worklog-note-row">
                      <span v-if="wl.recurringOccurrenceDate" class="mono worklog-meta-note">期次 {{ wl.recurringOccurrenceDate }}</span>
                      <span
                        v-if="wl.workCategory"
                        class="pill slate pill-square pill-mini"
                      >
                        {{ wl.workCategory }}
                      </span>
                      <span
                        v-if="entryTypeBadge(wl.entryType)"
                        class="pill pill-mini"
                        :class="entryTypeBadge(wl.entryType)!.tone"
                      >
                        {{ entryTypeBadge(wl.entryType)!.label }}
                      </span>
                      <span>{{ displayMentionText(wl.note, store.people) }}</span>
                    </div>
                  </td>
                  <td class="mono tabular col-nowrap">
                    <span v-if="wl.hours !== null" class="worklog-hours-val">
                      {{ wl.hours.toFixed(1) }}h
                    </span>
                    <span
                      v-else
                      class="pill warn worklog-fill-hours-pill"
                      title="点击补填工时"
                      @click="startEdit(wl)"
                    >
                      待补工时
                    </span>
                  </td>
                  <td class="col-nowrap col-actions">
                    <div class="row-icon-actions">
                      <button
                        type="button"
                        class="row-icon-btn"
                        title="编辑该条工作记录"
                        @click="startEdit(wl)"
                      >
                        <Pencil :size="13" />
                      </button>
                      <button
                        type="button"
                        class="row-icon-btn danger"
                        title="删除该条工作记录"
                        @click="removeWorklog(wl)"
                      >
                        <Trash2 :size="13" />
                      </button>
                    </div>
                  </td>
                </template>
              </tr>
              </template>

              <tr v-if="visibleLogs.length === 0">
                <td
                  colspan="6"
                  class="worklog-empty-cell"
                >
                  {{ periodLabel }}（{{ periodRangeHint }}）暂无工作流水，可在上方登记任意日期记录或切换统计周期。
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 项目实际工时汇总 -->
      <details class="worklog-summary-toggle">
        <summary>按项目查看实际工时汇总</summary>
      <div class="worklog-summary-grid">
        <div class="panel-card worklog-card">
          <div class="panel-head">
            <div>
              <div class="panel-title">各项目已登记工时与人天汇总</div>
              <div class="worklog-summary-sub">
                {{ periodLabel }}（{{ periodRangeHint }}）· 按 {{ store.hoursPerDay }}h/人天折算
              </div>
            </div>
            <div class="seg-group">
              <button
                v-for="opt in PERIOD_OPTIONS"
                :key="opt.key"
                type="button"
                class="seg-btn"
                :class="{ active: statPeriod === opt.key }"
                @click="statPeriod = opt.key"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>
          <div class="panel-body padded worklog-summary-body">
            <div
              v-if="byProjectRows.length === 0"
              class="worklog-summary-empty"
            >
              {{ periodLabel }}暂无已登记工时记录，可切换「全部历史」或先在上方填报。
            </div>
            <div v-for="row in byProjectRows" :key="row.key">
              <div class="worklog-project-row-head">
                <span class="worklog-project-name">
                  {{ row.name }}
                </span>
                <span class="mono tabular worklog-project-hours">
                  已登记 {{ row.hours.toFixed(1) }}h ({{ store.hoursToManDays(row.hours).toFixed(2) }} 人天)
                  <span v-if="row.pendingCount > 0" class="pill warn worklog-project-pending">
                    待补 {{ row.pendingCount }}
                  </span>
                </span>
              </div>
              <div class="progress-track worklog-progress-track">
                <div
                  class="progress-fill"
                  :style="{ width: `${row.percent}%`, background: row.color }"
                />
              </div>
            </div>
          </div>
        </div>

      </div>
      </details>
    </div>
  </div>
</template>

<style scoped>
.worklog-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.worklog-card {
  margin-bottom: 0;
}

.worklog-rate-hint,
.worklog-helper-hint {
  font-size: 11px;
  color: var(--text-muted);
}

.worklog-composer-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}

.worklog-date-input {
  width: 142px;
}

.worklog-person-select {
  width: 132px;
}

.worklog-target-select {
  width: 260px;
  flex: 0 1 260px;
}

.worklog-hours-wrap {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.worklog-hours-input {
  width: 100px;
}

.worklog-hours-unit {
  font-size: 12px;
  color: var(--text-muted);
}

.worklog-note-wrap {
  flex: 1 1 220px;
  min-width: 210px;
}

.worklog-more {
  flex: 1 0 100%;
  min-width: 0;
}

.worklog-more > summary,
.worklog-summary-toggle > summary {
  cursor: pointer;
  color: var(--text-secondary);
  font-size: 12px;
  padding: 7px 0;
}

.worklog-more-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 8px;
  align-items: center;
}

.worklog-project-select {
  width: 185px;
}

.worklog-module-select {
  width: 240px;
}

.worklog-scope-select {
  width: 185px;
}

.worklog-category-select {
  width: 136px;
}

.worklog-entry-type-select {
  width: 124px;
}

.worklog-stack .mini-select {
  max-width: 100%;
}

.worklog-filter-cluster {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.worklog-filter-person-select {
  width: 164px;
  height: 27px;
  font-size: 11.5px;
}

.worklog-summary-stats {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.worklog-pending-pill {
  margin-left: 5px;
}

.col-nowrap {
  white-space: nowrap;
}

.col-actions {
  text-align: right;
}

.worklog-date-heading th {
  background: var(--bg-surface-2);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 650;
  text-align: left;
}

.worklog-table-row {
  cursor: default;
}

.dense-table tbody tr.worklog-editing-row,
.dense-table tbody tr.worklog-editing-row:hover {
  background: var(--bg-active);
}

.dense-table tbody tr.worklog-editing-row td {
  vertical-align: top;
  padding-top: 9px;
  padding-bottom: 9px;
}

.worklog-edit-ctrl {
  height: 26px;
  font-size: 11.5px;
}

.worklog-edit-ctrl-sm {
  height: 25px;
  font-size: 11.5px;
}

.worklog-edit-date {
  width: 136px;
}

.worklog-edit-person {
  width: 116px;
}

.worklog-edit-full {
  width: 100%;
  max-width: 100%;
  min-width: 0;
}

.worklog-edit-attribution {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: clamp(220px, 24cqi, 320px);
  max-width: 100%;
  min-width: 0;
}

.worklog-edit-subrow {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
  min-width: 0;
}

.worklog-edit-module {
  flex: 1 1 140px;
  min-width: 0;
}

.worklog-edit-scope {
  flex: 0 0 124px;
  width: 124px;
}

.worklog-edit-note-col {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 220px;
}

:deep(.mention-editor__input.worklog-edit-note) {
  height: auto;
  min-height: 48px;
  padding: 5px 8px;
  font-size: 12px;
  line-height: 1.45;
  resize: vertical;
}

.worklog-edit-category {
  width: 124px;
}

.worklog-edit-entry-type {
  width: 112px;
}

.worklog-edit-hours {
  width: 88px;
}

.worklog-date-cell {
  font-size: 11.5px;
}

.worklog-inline-pill {
  margin-left: 5px;
  font-size: 10px;
  padding: 1px 5px;
}

.worklog-attr-stack {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.worklog-attr-row {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.worklog-attr-subrow {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.worklog-meta-note {
  font-size: 10.5px;
  color: var(--text-muted);
}

.worklog-item-title {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-primary);
  max-width: 210px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.worklog-target-activity-hint {
  flex: 1 0 100%;
  max-width: 100%;
  min-width: 0;
  font-size: 11px;
  line-height: 1.4;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.worklog-target-activity-hint--edit {
  flex: 0 0 auto;
  width: 100%;
  font-size: 10.5px;
}

.worklog-target-activity-label {
  font-weight: 550;
  color: var(--text-secondary);
}

.pill-mini {
  font-size: 10px;
  padding: 1px 5px;
}

.pill-mini.is-muted {
  color: var(--text-muted);
}

.worklog-note-row {
  display: flex;
  align-items: baseline;
  gap: 5px;
  flex-wrap: wrap;
}

.worklog-hours-val {
  font-weight: 650;
}

.worklog-fill-hours-pill {
  cursor: pointer;
}

.worklog-empty-cell {
  text-align: center;
  padding: 30px;
  color: var(--text-muted);
}

.worklog-summary-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}

@container main-canvas (max-width: 860px) {
  .worklog-summary-grid {
    grid-template-columns: 1fr;
  }
}

.worklog-summary-sub {
  font-size: 11px;
  color: var(--text-muted);
  margin-top: 2px;
}

.worklog-summary-body {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.worklog-summary-empty {
  font-size: 12px;
  color: var(--text-muted);
  text-align: center;
  padding: 12px 0;
}

.worklog-project-row-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  margin-bottom: 3px;
}

.worklog-project-name {
  font-weight: 550;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.worklog-project-hours {
  flex-shrink: 0;
}

.worklog-project-pending {
  margin-left: 4px;
  font-size: 10px;
}

.worklog-progress-track {
  width: 100%;
}
</style>
