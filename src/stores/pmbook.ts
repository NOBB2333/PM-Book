import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import {
  createDefaultWorkspaceConfig,
  createEmptyWorkspace,
  createSeedWorkspace,
  DEFAULT_PROJECT_ROLES,
  DEFAULT_WORK_CATEGORIES,
  PM_LIFECYCLE_FOLDERS,
  PM_STATUSES,
  PM_TODAY,
} from '@/data/seed';
import {
  filterItemsInCurrentWeek,
  getWeekRange,
  isDateInWeek,
  todayLocalStr,
} from '@core/week';
export { daysBetween } from '@core/week';
import {
  getEffectiveLastMovedAt,
  getEffectiveStaleDays,
  getLatestEffectiveActivity,
  isPlannedWorklog,
  isStrictYmd,
  type LatestEffectiveActivity,
} from '@core/itemActivity';
import { sumActualProjectHours, hoursToPersonDays } from '@core/worklogTotals';
import { applyWorkItemStatusTransition } from '@core/workItemStatus';
import { createActivityId, createChildId } from '@core/activityId';
import { findProjectDirectoryConflict, projectDirectoryKey } from '@core/projectDirectories';
import { applyWorkItemPriority, isPriorityLevel } from '@core/workItemPriority';
import { createPersonRecord, updatePersonRecord, selectPeople, personRemoval, setPersonArchived, type PersonInput, type PersonPatch } from '@core/people';
import type {
  AiMessage,
  AppNotification,
  AssignmentStatus,
  AttachmentCategory,
  BatchAttachment,
  CanonicalWorkItemType,
  ConfirmDialogState,
  Contract,
  ContractDirection,
  ContractModule,
  ContractRef,
  ContractScope,
  ContractTeam,
  FreeNote,
  HolidayRule,
  InspectorState,
  LocalFileRef,
  Meeting,
  MeetingCandidate,
  MeetingMediaFile,
  MentionSourceKind,
  Milestone,
  MilestoneStatus,
  NotificationLevel,
  PaymentInstallment,
  Person,
  PersistedWorkspaceData,
  PriorityLevel,
  Project,
  ProjectRole,
  RecurringTaskRule,
  ReportSnapshot,
  RiskItem,
  RiskKind,
  RouteKey,
  SavedItemView,
  SignalCapture,
  SourceRef,
  StatusMeta,
  ToastItem,
  WorkItem,
  WorkItemStatus,
  WorkItemType,
  WorkAttributionMode,
  Worklog,
  WorkspaceConfig,
  WorkspaceTab,
} from '@/types/pmbook';
import {
  canSetParent,
  canSetWorkItemParent,
  computeExpectedWorkItemRelativeDir,
  computeHierarchyRollup,
  exportContractModulesToCsv,
  findContractAndModule,
  flattenHierarchyTree,
  getDirectChildItems,
  normalizeBoundFolderPath,
  parseContractModulesBatchText,
  resolveItemAttribution,
  type HierarchyRollupResult,
  type ParsedModuleDraft,
} from '@core/hierarchyRollup';
import { clearFormDraft, flushPendingFormDraftSaves, getActiveDraftNamespace, hydrateDraftsFromDesktop, loadFormDraft, remapItemFormDrafts, remapMeetingFormDrafts, remapNoteFormDrafts, saveFormDraft, setActiveDraftNamespace } from '@/utils/drafts';
import { createTemporaryMentionPerson, mentionName, splitMentionText, temporaryMentionsInText } from '@/utils/mentions';
import { splitQuickCapture } from '@/utils/quickCapture';
import { normalizeProjectUsage, recommendProjects, recordProjectUsage, type ProjectUsage } from '@/utils/projectUsage';
import { previewWorkspaceStorage } from '@/utils/previewWorkspaceStorage';
import { isQuickCreateDraftBook, QUICK_CREATE_BOOK_KEY, remapQuickCreateDraftBook } from '@/utils/quickCreateDraftBook';
import { extractMentionedPersonIds } from '@core/mentions';
import { normalizeContract, normalizeWorkItem } from '@core/workspaceNormalization';
import { rebaseInFlightAfterMerge } from '@/utils/rebaseInFlight';
import { mergeGuardedCollection } from '@/utils/mergeGuardedCollections';
import { createReportActions } from '@/features/reports/reportActions';
import { createWorklogActions } from '@/features/worklogs/worklogActions';
import { isValidCalendarDate, meetingCalendarOccurrences, meetingWorklogDate } from '@core/meetingSchedule';
import { getRecurringTaskOccurrences } from '@core/recurringTasks';
import { isMeetingCandidateUnresolved as isMeetingCandidateUnresolvedShared } from '@core/meetingItemLinks';
import type {
  AnalyticsQueryInput,
  BackupInfo,
  FtsSearchHit,
  RecordMutationResult,
  ProtectedWorkspaceConflict,
  WorkspaceAnalyticsSummary,
} from '../../electron/db';
import type { BatchRelocateResult, RelocationCandidate, ScannedDiskFile } from '../../electron/filesystem';

export function todayStr(): string {
  return todayLocalStr();
}

/** An unknown last movement is not evidence that the item has stalled. */
export function getWorkItemStaleDays(
  item: Pick<
    WorkItem,
    'lastMovedAt' | 'nonWorklogMovedAt' | 'statusUpdatedAt' | 'completedAt' | 'activities' | 'assignments' | 'recurrence'
  >,
  refStr: string = todayStr(),
  worklogById?: ReadonlyMap<string, Pick<Worklog, 'entryType' | 'date'>>
): number | null {
  if (item.recurrence) return null;
  return getEffectiveStaleDays(item, refStr, worklogById);
}

export function routeLabel(route: RouteKey): string {
  const map: Record<RouteKey, string> = {
    cockpit: '指挥中心',
    projects: '项目矩阵',
    inbox: '收件箱',
    notes: '自由笔记',
    items: '需求与任务',
    milestones: '里程碑',
    risks: '风险与问题',
    meetings: '会议纪要',
    people: '人员池',
    calendar: '个人日历',
    'hours-dashboard': '工时看板',
    'project-analytics': '多维分析',
    reports: '工作报告',
    files: '本地资料',
    contracts: '合同付款',
    worklogs: '工作与工时',
    settings: '系统配置',
  };
  return map[route] ?? route;
}

export interface AmbiguousModuleDraftCandidate {
  draftIndex: number;
  code: string;
  name: string;
  draftPath: string;
  candidateModules: Array<{ id: string; code: string; name: string; path: string; linked: boolean }>;
}

function makeLocalWorkspaceUid(): string {
  return `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export const usePmBookStore = defineStore('pmbook', () => {
  const initial = createEmptyWorkspace();
  const initialWorkspaceUid = makeLocalWorkspaceUid();
  setActiveDraftNamespace(`prod:${initialWorkspaceUid}`);

  const projects = ref<Project[]>(initial.projects);
  const people = ref<Person[]>(initial.people);
  const workItems = ref<WorkItem[]>(initial.workItems);
  const signals = ref<SignalCapture[]>(initial.signals);
  const meetings = ref<Meeting[]>(initial.meetings);
  const files = ref<LocalFileRef[]>(initial.files);
  const contracts = ref<Contract[]>(initial.contracts);
  const worklogs = ref<Worklog[]>(initial.worklogs);
  const reportSnapshots = ref<ReportSnapshot[]>(initial.reportSnapshots);
  const notifications = ref<AppNotification[]>([]);
  const notes = ref<FreeNote[]>([]);
  const milestones = ref<Milestone[]>([]);
  const risks = ref<RiskItem[]>([]);
  const workspaceConfig = ref<WorkspaceConfig>(createDefaultWorkspaceConfig());
  const projectUsage = ref<ProjectUsage>({});
  let projectUsageNamespace = '';
  const confirmDialog = ref<ConfirmDialogState | null>(null);

  const hoursPerDay = ref<number>(8);
  const idSequences = ref<Record<string, number>>({});
  const isSampleMode = ref<boolean>(false);
  const activeWorkspaceNamespace = ref(getActiveDraftNamespace());
  const workspaceReadBlocked = ref<boolean>(false);
  const workspaceTransitionLabel = ref<string | null>(null);
  const saveError = ref<string>('');
  const protectedSaveConflicts = ref<ProtectedWorkspaceConflict[]>([]);
  let protectedConflictNamespace = '';
  const backups = ref<BackupInfo[]>([]);
  const pendingRelocation = ref<{ projectId: string; unresolved: RelocationCandidate[] } | null>(null);
  const projectScanWarnings = ref<
    Record<string, { scanError?: string; truncated?: boolean; reasons: string[]; scannedAt: string }>
  >({});

  const theme = ref<'light' | 'dark'>(initial.theme);
  const railCollapsed = ref(false);
  const tabs = ref<WorkspaceTab[]>(initial.tabs);
  const activeTabId = ref<string>(initial.activeTabId);

  const inspector = ref<InspectorState | null>(null);
  const inspectorWidth = ref(460);
  const aiOpen = ref(false);
  const cliOpen = ref(false);
  const notifOpen = ref(false);
  const quickCaptureOpen = ref(false);
  const cmdPaletteOpen = ref(false);
  const newProjectModalOpen = ref(false);
  const terminatingItemId = ref<string | null>(null);

  const selectedMeetingId = ref<string>('');
  const meetingOccurrencePreview = ref<{ seriesId: string; occurrenceDate: string; displayedDate: string; workspaceUid: string } | null>(null);
  const selectedNoteId = ref<string>('');
  const selectedContractId = ref<string>('');
  const storagePath = ref<string>(
    typeof window !== 'undefined' && window.desktop
      ? '本地 SQLite 数据库 (~/.pmbook/pmbook.db)'
      : previewWorkspaceStorage ? '浏览器开发预览' : '桌面数据库不可用'
  );
  const currentDate = ref<string>(todayStr());

  function refreshCurrentDate(): void {
    const next = todayStr();
    if (currentDate.value !== next) {
      currentDate.value = next;
    }
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', refreshCurrentDate);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refreshCurrentDate();
      });
    }
    const timer = window.setInterval(refreshCurrentDate, 60_000);
    if (typeof timer === 'object' && timer && 'unref' in timer && typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
  }

  const worklogById = computed<Map<string, Worklog>>(() => {
    const map = new Map<string, Worklog>();
    for (const wl of worklogs.value) map.set(wl.id, wl);
    return map;
  });

  function getItemEffectiveLastMovedAt(item: WorkItem, asOfDate: string = currentDate.value): string {
    return getEffectiveLastMovedAt(item, asOfDate, worklogById.value);
  }

  function getItemStaleDays(item: WorkItem, asOfDate: string = currentDate.value): number | null {
    if (item.recurrence) return null;
    return getEffectiveStaleDays(item, asOfDate, worklogById.value);
  }

  function getItemLatestEffectiveActivity(
    item: WorkItem,
    asOfDate: string = currentDate.value
  ): LatestEffectiveActivity | null {
    return getLatestEffectiveActivity(item, asOfDate, worklogById.value);
  }

  const toasts = ref<ToastItem[]>([]);
  const aiHistory = ref<AiMessage[]>([
    {
      role: 'assistant',
      text: '我是 PM Book 本地项目记忆助手。所有检索均基于你的本地 SQLite 项目数据，仅提供整理与溯源建议，不会擅自修改状态、终止事项或编造工时。',
      cites: [],
    },
  ]);
  const cliLines = ref<string[]>([
    'PM Book Local Core CLI (scripts/pmbook-cli.mjs · SQLite 同源核心)',
    '输入 help 查看可用命令，或点击顶部快捷命令执行。',
  ]);

  type DesktopSaveOptions = NonNullable<
    Parameters<NonNullable<NonNullable<Window['desktop']>['saveWorkspace']>>[1]
  > & {
    expectedWorkspaceUid?: string;
  };

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let saveInFlight: Promise<boolean> | null = null;
  let pendingResave = false;
  let hasHydratedOnce = false;
  let activeWorkspaceUid = initialWorkspaceUid;
  let localMutationSeq = 0;
  let lastSyncedMutationSeq = 0;
  // SQL analytics may only replace the live view while it describes this
  // exact, fully saved workspace snapshot.
  const analyticsChangeEpoch = ref(0);
  let listenersBound = false;
  let lastSyncedRevision: number | undefined;
  let lastSyncedSnapshot: PersistedWorkspaceData | null = null;
  let workspaceTransitionEpoch = 0;
  let successfulDesktopReadEpoch = 0;
  let pendingCommittedNoteRemap: (() => boolean) | null = null;
  type RecordConfirmation = {
    key: string;
    workspaceUid: string;
    sampleMode: boolean;
    notification: AppNotification;
    isCommitted: (snapshot: PersistedWorkspaceData) => boolean;
    rebase?: (sent: PersistedWorkspaceData, rebasedSent: PersistedWorkspaceData,
      live: PersistedWorkspaceData, rebasedLive: PersistedWorkspaceData,
      sentRemaps: Record<string, Record<string, string>>, liveRemaps: Record<string, Record<string, string>>) => void;
  };
  let recordConfirmations: RecordConfirmation[] = [];

  function queueRecordConfirmation(key: string, notification: AppNotification,
    isCommitted: (snapshot: PersistedWorkspaceData) => boolean): RecordConfirmation {
    const confirmation = { key, workspaceUid: activeWorkspaceUid, sampleMode: isSampleMode.value, notification, isCommitted };
    recordConfirmations = recordConfirmations.filter((pending) =>
      pending.key !== key || pending.workspaceUid !== confirmation.workspaceUid || pending.sampleMode !== confirmation.sampleMode);
    recordConfirmations.push(confirmation);
    return confirmation;
  }

  function sameRecordValue(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, index) => sameRecordValue(value, b[index]));
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return false;
    const left = a as Record<string, unknown>; const right = b as Record<string, unknown>;
    const keys = Object.keys(left).sort(); const otherKeys = Object.keys(right).sort();
    return keys.length === otherKeys.length && keys.every((key, index) => key === otherKeys[index] && sameRecordValue(left[key], right[key]));
  }

  function acknowledgeRecordConfirmations(): void {
    if (pendingResave || localMutationSeq !== lastSyncedMutationSeq || !lastSyncedSnapshot) return;
    const current = recordConfirmations.filter((entry) =>
      entry.workspaceUid === activeWorkspaceUid && entry.sampleMode === isSampleMode.value);
    if (!current.length) return;
    recordConfirmations = recordConfirmations.filter((entry) => !current.includes(entry));
    for (const entry of current) {
      if (entry.isCommitted(lastSyncedSnapshot)) showPreparedToast(entry.notification);
      else pushToast('保存结果与本次操作不一致，请检查记录', 'warn');
    }
    // A snapshot fallback has already committed the data; persist its confirmed
    // result notifications in the following save, never in the attempted edit.
    localMutationSeq += 1;
    pendingResave = true;
  }
  const inspectorPeopleEpoch = ref(0);
  const inspectorSavedEpoch = ref(0);
  const inspectorDraftFlushEpoch = ref(0);
  let inspectorPersistedItems: { workspaceUid: string; sampleMode: boolean; items: WorkItem[] } | null = null;

  function inspectorSavedItem(id: string): WorkItem | undefined {
    if (inspectorPersistedItems?.workspaceUid !== activeWorkspaceUid || inspectorPersistedItems.sampleMode !== isSampleMode.value) return undefined;
    return inspectorPersistedItems.items.find((item) => item.id === id);
  }
  const pendingExternalChangeModes = new Set<'prod' | 'sample'>();
  const inFlightPhysicalFileOps = new Set<Promise<unknown>>();
  const inFlightMaterializingDirs = new Map<string, { dir: string; rootPath: string; count: number }>();
  let transitionDone: Promise<void> | null = null;

  function trackPhysicalFileOp<T>(promise: Promise<T>): Promise<T> {
    inFlightPhysicalFileOps.add(promise);
    void promise.then(
      () => inFlightPhysicalFileOps.delete(promise),
      () => inFlightPhysicalFileOps.delete(promise)
    );
    return promise;
  }

  async function waitForWorkspaceTransition(): Promise<void> {
    while (transitionDone) await transitionDone;
  }

  function syncDraftNamespaceForActiveWorkspace(
    sampleMode: boolean,
    wsUid: string,
    deferIdentity = false
  ): void {
    const cleanUid = wsUid.trim();
    if (!cleanUid) throw new Error('A workspace UID is required for drafts');
    const primaryNs = `${sampleMode ? 'sample' : 'prod'}:${cleanUid}`;
    setActiveDraftNamespace(primaryNs);
    if (!deferIdentity) activeWorkspaceNamespace.value = primaryNs;
    syncProjectUsageNamespace();
  }

  function projectUsageDraftKey(): string {
    // Keep recommendations scoped to the active workspace.
    return `project-usage:${getActiveDraftNamespace()}`;
  }

  function syncProjectUsageNamespace(force = false): void {
    const next = getActiveDraftNamespace();
    if (!force && projectUsageNamespace === next) return;
    projectUsageNamespace = next;
    projectUsage.value = normalizeProjectUsage(loadFormDraft(projectUsageDraftKey()), todayStr());
  }

  function ensureWorkspaceWritable(): boolean {
    if (workspaceTransitionLabel.value) {
      pushToast(`正在${workspaceTransitionLabel.value}，暂时无法编辑数据，请等待完成后再操作`, 'warn');
      return false;
    }
    if (workspaceReadBlocked.value) {
      pushToast('当前数据库读取异常尚未恢复，为防止覆盖磁盘原有数据已暂停编辑，请先排查并重试读取或导入数据库', 'error');
      return false;
    }
    return true;
  }

  function allocateIdForSequenceMap(
    prefix: string,
    existingIds: string[],
    seqMap: Record<string, number>,
    padWidth = 3
  ): string {
    const re = new RegExp(`^${prefix}-(\\d+)$`);
    let maxNum = seqMap[prefix] ?? 0;
    for (const id of existingIds) {
      const m = re.exec(id);
      if (m) {
        const n = Number(m[1]);
        if (n > maxNum) maxNum = n;
      }
    }
    const next = maxNum + 1;
    seqMap[prefix] = next;
    return `${prefix}-${String(next).padStart(padWidth, '0')}`;
  }

  // Non-reusable monotonic internal ID allocator (persisted in SQLite meta)
  function allocateId(prefix: string, existingIds: string[], padWidth = 3): string {
    return allocateIdForSequenceMap(prefix, existingIds, idSequences.value, padWidth);
  }

  function serializeWorkspace(): PersistedWorkspaceData {
    return JSON.parse(
      JSON.stringify({
        workspaceUid: activeWorkspaceUid,
        projects: projects.value,
        people: people.value,
        workItems: workItems.value,
        signals: signals.value,
        meetings: meetings.value,
        files: files.value,
        contracts: contracts.value,
        worklogs: worklogs.value,
        reportSnapshots: reportSnapshots.value,
        notifications: notifications.value.slice(0, 150),
        notes: notes.value,
        milestones: milestones.value,
        risks: risks.value,
        workspaceConfig: workspaceConfig.value,
        hoursPerDay: hoursPerDay.value,
        idSequences: idSequences.value,
        theme: theme.value,
        tabs: tabs.value,
        activeTabId: activeTabId.value,
      })
    ) as PersistedWorkspaceData;
  }

  function applyWorkspaceData(rawInput: Partial<PersistedWorkspaceData>): void {
    analyticsChangeEpoch.value += 1;
    const rawUid = (rawInput as { workspaceUid?: unknown }).workspaceUid;
    const data = rawInput;
    const normUid = (data as { workspaceUid?: unknown }).workspaceUid;
    const incomingUid =
      typeof rawUid === 'string' && rawUid.trim()
        ? rawUid.trim()
        : typeof normUid === 'string' && normUid.trim()
          ? normUid.trim()
          : '';
    if (incomingUid) {
      activeWorkspaceUid = incomingUid;
    }
    if (Array.isArray(data.projects)) projects.value = data.projects;
    if (Array.isArray(data.people)) people.value = data.people;
    if (Array.isArray(data.workItems)) {
      workItems.value = data.workItems.map(normalizeWorkItem);
    }
    if (Array.isArray(data.signals)) signals.value = data.signals;
    if (Array.isArray(data.meetings)) meetings.value = data.meetings;
    if (Array.isArray(data.files)) files.value = data.files;
    if (Array.isArray(data.contracts)) {
      contracts.value = data.contracts.map(normalizeContract);
    }
    if (Array.isArray(data.worklogs)) worklogs.value = data.worklogs;
    if (Array.isArray(data.reportSnapshots)) reportSnapshots.value = data.reportSnapshots;
    if (Array.isArray(data.notifications)) notifications.value = data.notifications;
    if (Array.isArray(data.notes)) notes.value = data.notes;
    else if (!data.notes) notes.value = [];
    if (Array.isArray(data.milestones)) milestones.value = data.milestones;
    else if (!data.milestones) milestones.value = [];
    if (Array.isArray(data.risks)) risks.value = data.risks;
    else if (!data.risks) risks.value = [];
    if (data.workspaceConfig && typeof data.workspaceConfig === 'object') {
      const defaults = createDefaultWorkspaceConfig();
      const savedHolidays =
        data.workspaceConfig.holidays && typeof data.workspaceConfig.holidays === 'object'
          ? data.workspaceConfig.holidays
          : {};
      const deletedSet = new Set<string>(
        Array.isArray(data.workspaceConfig.deletedHolidayDates) ? data.workspaceConfig.deletedHolidayDates : []
      );

      const mergedHolidays: Record<string, HolidayRule> = { ...savedHolidays };
      for (const [d, rule] of Object.entries(defaults.holidays)) {
        if (!Object.prototype.hasOwnProperty.call(mergedHolidays, d) && !deletedSet.has(d)) {
          mergedHolidays[d] = rule;
        }
      }

      workspaceConfig.value = {
        folderTemplates:
          Array.isArray(data.workspaceConfig.folderTemplates) && data.workspaceConfig.folderTemplates.length > 0
            ? data.workspaceConfig.folderTemplates
            : defaults.folderTemplates,
        rolePresets:
          Array.isArray(data.workspaceConfig.rolePresets) && data.workspaceConfig.rolePresets.length > 0
            ? data.workspaceConfig.rolePresets
            : defaults.rolePresets,
        workCategories:
          Array.isArray(data.workspaceConfig.workCategories) && data.workspaceConfig.workCategories.length > 0
            ? data.workspaceConfig.workCategories
            : defaults.workCategories,
        savedItemViews: Array.isArray(data.workspaceConfig.savedItemViews)
          ? data.workspaceConfig.savedItemViews
          : [],
        weeklyTargetHours:
          typeof data.workspaceConfig.weeklyTargetHours === 'number' && data.workspaceConfig.weeklyTargetHours > 0
            ? data.workspaceConfig.weeklyTargetHours
            : defaults.weeklyTargetHours,
        defaultAutoInitFolders:
          typeof data.workspaceConfig.defaultAutoInitFolders === 'boolean'
            ? data.workspaceConfig.defaultAutoInitFolders
            : defaults.defaultAutoInitFolders,
        holidays: mergedHolidays,
        deletedHolidayDates: [...deletedSet],
      };
    } else {
      workspaceConfig.value = createDefaultWorkspaceConfig();
    }
    syncProjectUsageNamespace(true);
    if (typeof data.hoursPerDay === 'number' && data.hoursPerDay > 0) hoursPerDay.value = data.hoursPerDay;
    for (const p of projects.value) {
      if (worklogs.value.some((wl) => wl.projectId === p.id)) {
        syncProjectUsedDays(p.id);
      }
    }
    if (data.idSequences && typeof data.idSequences === 'object') idSequences.value = { ...data.idSequences };
    if (data.theme === 'light' || data.theme === 'dark') theme.value = data.theme;
    if (Array.isArray(data.tabs) && data.tabs.length > 0) {
      const usedTabIds = new Set<string>();
      tabs.value = data.tabs.map((tab) => {
        const base = tab.id || 'T-restored';
        let id = base;
        let suffix = 1;
        while (usedTabIds.has(id)) id = `${base}-${suffix++}`;
        usedTabIds.add(id);
        return id === tab.id ? tab : { ...tab, id };
      });
    }
    for (const tab of tabs.value) {
      if (tab.route === 'items') {
        refreshTabLabel(tab);
      }
    }
    if (typeof data.activeTabId === 'string') activeTabId.value = data.activeTabId;
    if (!selectedMeetingId.value && meetings.value[0]) selectedMeetingId.value = meetings.value[0].id;
    if (!selectedContractId.value && contracts.value[0]) selectedContractId.value = contracts.value[0].id;
    document.documentElement.setAttribute('data-theme', theme.value);
  }

  function notifyMergeOutcome(
    conflictList: Array<{ collection: string; id: string; field: string; cliValue?: unknown; desktopValue?: unknown }>
  ): void {
    if (conflictList.length > 0) {
      const sample = conflictList
        .slice(0, 2)
        .map((c) => {
          const cliVal =
            c.cliValue !== undefined
              ? `（CLI 值：${String(typeof c.cliValue === 'string' ? c.cliValue : JSON.stringify(c.cliValue)).slice(0, 36)}）`
              : '';
          return `${c.id}.${c.field}${cliVal}`;
        })
        .join('、');
      // Full conflict record is durably persisted in SQLite `notifications` by `saveWorkspaceSafe`;
      // show transient toast here without duplicating persisted notification entry.
      const toastId = `toast-conflict-${Date.now()}`;
      toasts.value.push({
        id: toastId,
        level: 'warn',
        message: `检测到 ${conflictList.length} 处并发冲突：${sample}${conflictList.length > 2 ? ' 等' : ''}。已记录双方版本，请检查合并结果`,
      });
      setTimeout(() => {
        toasts.value = toasts.value.filter((t) => t.id !== toastId);
      }, 6000);
    } else {
      pushToast('检测到外部 CLI 并发写入，已完成无冲突自动合并', 'info');
    }
  }

  const quickCreateRemapListeners = new Set<(remaps: Record<string, Record<string, string>>) => void>();
  const noteRemapListeners = new Set<(remaps: Record<string, string>) => void>();

  function onQuickCreateIdRemap(listener: (remaps: Record<string, Record<string, string>>) => void): () => void {
    quickCreateRemapListeners.add(listener);
    return () => quickCreateRemapListeners.delete(listener);
  }

  function onBeforeNoteIdRemap(listener: (remaps: Record<string, string>) => void): () => void {
    noteRemapListeners.add(listener);
    return () => noteRemapListeners.delete(listener);
  }

  function beforeNoteIdRemap(remaps: Record<string, Record<string, string>> | undefined): boolean {
    const noteRemaps = remaps?.notes;
    if (!noteRemaps || !Object.keys(noteRemaps).length) return true;
    try {
      for (const listener of noteRemapListeners) listener(noteRemaps);
      return true;
    } catch {
      // SQLite has committed already. Stage the note draft under its committed
      // ID even if the editor callback fails, so a renderer restart can recover it.
      const move = remapNoteFormDrafts(noteRemaps);
      void move.diskPersisted.then((ok) => {
        if (!ok) pushToast('笔记草稿编号调整未能全部写入磁盘，原草稿仍保留，请检查存储权限', 'error');
      });
      workspaceReadBlocked.value = true;
      saveError.value = '数据库已保存，但本地笔记编号同步失败；草稿已保留，请重试恢复工作区';
      pushToast(saveError.value, 'error');
      return false;
    }
  }

  // Migrate even if the list view was unmounted while a save was pending.
  // Run before replacing workspace data, so a synchronous tab watcher cannot
  // mistake an ID remap for navigation to another project.
  function beforeQuickCreateIdRemap(remaps: Record<string, Record<string, string>> | undefined): void {
    if (!remaps || !['projects', 'contractModules', 'people'].some((key) => Object.keys(remaps[key] ?? {}).length)) return;
    if (Object.keys(remaps.people ?? {}).length) inspectorPeopleEpoch.value += 1;
    try {
      const book = loadFormDraft<unknown>(QUICK_CREATE_BOOK_KEY);
      if (book !== null) {
        if (!isQuickCreateDraftBook(book)) throw new Error('invalid quick-create draft book');
        saveFormDraft(QUICK_CREATE_BOOK_KEY, remapQuickCreateDraftBook(book, remaps));
      }
    } catch {
      // SQLite already committed; leave the original draft intact and report
      // the recoverable draft issue without misreporting the database save.
      pushToast('编号调整时无法迁移快建草稿，原草稿已保留，请检查后重试', 'warn');
    }
    for (const listener of quickCreateRemapListeners) {
      try { listener(remaps); } catch {
        pushToast('编号调整时无法刷新快建草稿，请重新打开需求与任务', 'warn');
      }
    }
  }

  function applyUiSelectionRemaps(remaps: Record<string, Record<string, string>> | undefined): void {
    if (!remaps) return;
    const draftMove = remapItemFormDrafts(remaps.workItems, remaps.files);
    if (draftMove.conflicts) {
      pushToast(`事项编号调整时发现 ${draftMove.conflicts} 份已有草稿，已保留在对应事项详情中供查看`, 'warn');
    }
    void draftMove.diskPersisted.then((ok) => {
      if (!ok) pushToast('草稿编号调整未能全部写入磁盘，原草稿仍保留，请检查存储权限', 'error');
    });
    const meetingDraftMove = remapMeetingFormDrafts(remaps.meetings);
    if (meetingDraftMove.conflicts) {
      pushToast(`会议编号调整时发现 ${meetingDraftMove.conflicts} 份已有草稿，已保留在对应会议详情中供查看`, 'warn');
    }
    void meetingDraftMove.diskPersisted.then((ok) => {
      if (!ok) pushToast('会议草稿编号调整未能全部写入磁盘，原草稿仍保留，请检查存储权限', 'error');
    });
    const noteDraftMove = remapNoteFormDrafts(remaps.notes);
    if (noteDraftMove.conflicts) {
      pushToast(`笔记编号调整时发现 ${noteDraftMove.conflicts} 份已有草稿，已保留在对应笔记中供查看`, 'warn');
    }
    void noteDraftMove.diskPersisted.then((ok) => {
      if (!ok) pushToast('笔记草稿编号调整未能全部写入磁盘，原草稿仍保留，请检查存储权限', 'error');
    });
    if (inspector.value) {
      const col =
        inspector.value.type === 'item'
          ? 'workItems'
          : inspector.value.type === 'person'
            ? 'people'
            : 'files';
      const mapped = remaps[col]?.[inspector.value.id];
      if (mapped) {
        inspector.value = { ...inspector.value, id: mapped };
      }
    }
    if (terminatingItemId.value && remaps.workItems?.[terminatingItemId.value]) {
      terminatingItemId.value = remaps.workItems[terminatingItemId.value];
    }
    if (selectedMeetingId.value && remaps.meetings?.[selectedMeetingId.value]) {
      selectedMeetingId.value = remaps.meetings[selectedMeetingId.value];
    }
    if (meetingOccurrencePreview.value && remaps.meetings?.[meetingOccurrencePreview.value.seriesId]) {
      meetingOccurrencePreview.value = { ...meetingOccurrencePreview.value, seriesId: remaps.meetings[meetingOccurrencePreview.value.seriesId] };
    }
    if (selectedNoteId.value && remaps.notes?.[selectedNoteId.value]) {
      selectedNoteId.value = remaps.notes[selectedNoteId.value];
    }
    if (selectedContractId.value && remaps.contracts?.[selectedContractId.value]) {
      selectedContractId.value = remaps.contracts[selectedContractId.value];
    }
    if (remaps.projects) {
      for (const tab of tabs.value) {
        if (tab.projectId && remaps.projects[tab.projectId]) {
          tab.projectId = remaps.projects[tab.projectId];
        }
      }
      syncProjectUsageNamespace();
      const usage = { ...projectUsage.value };
      const moved = Object.entries(remaps.projects).flatMap(([from, to]) =>
        from !== to && usage[from] ? [{ from, to, entry: usage[from] }] : []
      );
      for (const { from } of moved) delete usage[from];
      for (const { to, entry } of moved) {
        const current = usage[to];
        if (!current) {
          usage[to] = entry;
          continue;
        }
        const days = { ...current.days };
        for (const [day, count] of Object.entries(entry.days)) days[day] = (days[day] ?? 0) + count;
        usage[to] = { days, lastUsedAt: current.lastUsedAt > entry.lastUsedAt ? current.lastUsedAt : entry.lastUsedAt };
      }
      if (moved.length) {
        projectUsage.value = usage;
        saveFormDraft(projectUsageDraftKey(), usage);
      }
    }
  }

  async function executeSingleSave(): Promise<boolean> {
    if (workspaceReadBlocked.value) {
      return false;
    }
    const sentSeq = localMutationSeq;
    const sampleMode = isSampleMode.value;
    const targetWorkspaceUid = activeWorkspaceUid;
    const sentPayload = serializeWorkspace();
    const sentBaseRevision = lastSyncedRevision;
    const sentBaseSnapshot = lastSyncedSnapshot;

    if (window.desktop?.saveWorkspace) {
      let rejectedForConflict = false;
      try {
        const saveOpts: DesktopSaveOptions = {
          sampleMode,
          baseRevision: sentBaseRevision,
          baseSnapshot: sentBaseSnapshot ?? undefined,
          expectedWorkspaceUid: targetWorkspaceUid,
        };
        const res = await window.desktop.saveWorkspace(sentPayload, saveOpts);

        // A late failure belongs to the workspace that initiated the save.
        if (sampleMode !== isSampleMode.value || (targetWorkspaceUid && activeWorkspaceUid !== targetWorkspaceUid)) {
          return true;
        }
        const resObj = res as (typeof res & { ok?: boolean; error?: string; workspaceUid?: unknown }) | undefined;
        if (resObj && typeof resObj === 'object' && 'ok' in resObj && resObj.ok === false) {
          if (Array.isArray(resObj.protectedConflicts) && resObj.protectedConflicts.length) {
            rejectedForConflict = true;
            protectedSaveConflicts.value = resObj.protectedConflicts;
            protectedConflictNamespace = activeWorkspaceNamespace.value;
          }
          throw new Error(typeof resObj.error === 'string' && resObj.error ? resObj.error : '数据库保存失败');
        }

        if (resObj && typeof resObj.workspaceUid === 'string' && resObj.workspaceUid.trim()) {
          const returnedUid = resObj.workspaceUid.trim();
          if (returnedUid !== activeWorkspaceUid) {
            activeWorkspaceUid = returnedUid;
            (sentPayload as { workspaceUid?: string }).workspaceUid = returnedUid;
            syncDraftNamespaceForActiveWorkspace(sampleMode, returnedUid);
          }
        }

        saveError.value = '';
        protectedSaveConflicts.value = [];
        protectedConflictNamespace = '';
        const dirtyDuringSave = localMutationSeq !== sentSeq;

        if (res?.merged && res.data && typeof res.data === 'object') {
          inspectorPeopleEpoch.value += 1;
          const mergedData = res.data as Partial<PersistedWorkspaceData>;
          const conflictList = Array.isArray(res.conflicts) ? res.conflicts : [];
          if (res.idRemaps && recordConfirmations.length) {
            const live = serializeWorkspace();
            const rebased = rebaseInFlightAfterMerge(sentPayload, live, res.idRemaps, mergedData, sentBaseSnapshot);
            for (const entry of recordConfirmations) {
              if (entry.workspaceUid === activeWorkspaceUid && entry.sampleMode === sampleMode) {
                entry.rebase?.(sentPayload, rebased.rebasedSent, live, rebased.rebasedLive, res.idRemaps, rebased.uiIdRemaps);
              }
            }
          }

          let finishCommittedMerge: () => boolean;
          if (!dirtyDuringSave) {
            finishCommittedMerge = () => {
              if (!beforeNoteIdRemap(res.idRemaps)) return false;
              beforeQuickCreateIdRemap(res.idRemaps);
              applyWorkspaceData(mergedData);
              if (resObj && typeof resObj.workspaceUid === 'string' && resObj.workspaceUid.trim()) {
                activeWorkspaceUid = resObj.workspaceUid.trim();
              }
              syncDraftNamespaceForActiveWorkspace(sampleMode, activeWorkspaceUid);
              applyUiSelectionRemaps(res.idRemaps);
              if (typeof res.revision === 'number') lastSyncedRevision = res.revision;
              lastSyncedSnapshot = serializeWorkspace();
              lastSyncedMutationSeq = sentSeq;
              notifyMergeOutcome(conflictList);
              return true;
            };
          } else {
            // Local mutations happened while saveWorkspace was in-flight (e.g. Item B created while Item A was merging with CLI).
            // NEVER overwrite live state with stale merged `res.data`!
            // Rebase `sentPayload` (and live IDs + open UI selections if Save 1 remapped colliding IDs), then immediately queue a follow-up 3-way merge save.
            const liveNow = serializeWorkspace();
            const { rebasedSent, rebasedLive, liveChanged, uiIdRemaps } = rebaseInFlightAfterMerge(
              sentPayload,
              liveNow,
              res.idRemaps,
              mergedData,
              sentBaseSnapshot
            );
            finishCommittedMerge = () => {
              if (liveChanged) {
                if (!beforeNoteIdRemap(uiIdRemaps)) return false;
                beforeQuickCreateIdRemap(uiIdRemaps);
                applyWorkspaceData(rebasedLive);
                applyUiSelectionRemaps(uiIdRemaps);
              }
              lastSyncedSnapshot = rebasedSent;
              // Ensure the next save merges only edits made after the committed request.
              if (typeof res.revision === 'number') {
                lastSyncedRevision = sentBaseRevision !== undefined && sentBaseRevision !== res.revision
                  ? sentBaseRevision : res.revision - 1;
              }
              if (conflictList.length > 0) notifyMergeOutcome(conflictList);
              pendingResave = true;
              return true;
            };
          }
          if (!finishCommittedMerge()) {
            pendingCommittedNoteRemap = () => {
              if (sampleMode !== isSampleMode.value || activeWorkspaceUid !== targetWorkspaceUid) {
                workspaceReadBlocked.value = true;
                saveError.value = '工作区身份已变化，无法恢复已提交的笔记；草稿仍保留';
                return false;
              }
              if (!finishCommittedMerge()) return false;
              if (Array.isArray(mergedData.workItems)) {
                inspectorPersistedItems = { workspaceUid: activeWorkspaceUid, sampleMode, items: mergedData.workItems };
                inspectorSavedEpoch.value += 1;
              }
              return true;
            };
            return false;
          }
        } else {
          if (typeof res?.revision === 'number') {
            lastSyncedRevision = res.revision;
          }
          lastSyncedSnapshot = sentPayload;
          if (!dirtyDuringSave) {
            lastSyncedMutationSeq = sentSeq;
          } else {
            pendingResave = true;
          }
        }
        // A rebase baseline can differ from the committed merge result.  Only
        // acknowledge drafts against the actual result returned by SQLite.
        const persistedItems = res?.merged ? (res.data as Partial<PersistedWorkspaceData> | undefined)?.workItems : sentPayload.workItems;
        if (Array.isArray(persistedItems)) {
          inspectorPersistedItems = { workspaceUid: activeWorkspaceUid, sampleMode, items: persistedItems };
          inspectorSavedEpoch.value += 1;
        }
        return true;
      } catch (err: unknown) {
        if (sampleMode !== isSampleMode.value || (targetWorkspaceUid && activeWorkspaceUid !== targetWorkspaceUid)) {
          return true;
        }
        const msg = err instanceof Error ? err.message : '未知存储错误';
        if (rejectedForConflict) {
          saveError.value = `保存遇到并发修改：${msg}`;
          pushToast('检测到并发修改，保存已暂停。请查看并处理冲突，当前内容已保留。', 'warn');
        } else {
          saveError.value = `数据库写入失败：${msg}`;
          pushToast(`保存失败：${msg}（原数据未丢弃，请检查磁盘权限）`, 'error');
        }
        return false;
      }
    }

    if (!previewWorkspaceStorage) {
      saveError.value = '桌面数据库不可用，无法保存工作区';
      pushToast(saveError.value, 'error');
      return false;
    }
    try {
      previewWorkspaceStorage.set(sampleMode, JSON.stringify(sentPayload));
      lastSyncedSnapshot = sentPayload;
      if (localMutationSeq === sentSeq) {
        lastSyncedMutationSeq = sentSeq;
      } else {
        pendingResave = true;
      }
      saveError.value = '';
      inspectorPersistedItems = { workspaceUid: activeWorkspaceUid, sampleMode, items: sentPayload.workItems };
      inspectorSavedEpoch.value += 1;
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '存储空间不足';
      saveError.value = `本地存储失败：${msg}`;
      pushToast(`保存失败：${msg}`, 'error');
      return false;
    }
  }

  function runSaveDrain(): Promise<boolean> {
    if (saveInFlight) {
      pendingResave = true;
      return saveInFlight;
    }
    const loop = (async () => {
      let allOk = true;
      do {
        pendingResave = false;
        const ok = await executeSingleSave();
        if (!ok) {
          allOk = false;
          pendingResave = false;
          break;
        }
        acknowledgeRecordConfirmations();
      } while (pendingResave || localMutationSeq !== lastSyncedMutationSeq);
      return allOk;
    })();

    saveInFlight = loop;
    void loop.finally(() => {
      if (saveInFlight === loop) saveInFlight = null;
      analyticsChangeEpoch.value += 1;
    });
    return loop;
  }

  function persist(options?: { allowDuringTransition?: boolean }): void {
    if (workspaceReadBlocked.value) {
      return;
    }
    if (workspaceTransitionLabel.value && !options?.allowDuringTransition) {
      return;
    }
    localMutationSeq += 1;
    analyticsChangeEpoch.value += 1;
    document.documentElement.setAttribute('data-theme', theme.value);
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void runSaveDrain();
    }, 120);
  }

  function tryPersistRecordDirect(
    collectionKey: 'notes' | 'worklogs',
    execute: (ctx: {
      sampleMode: boolean;
      expectedWorkspaceUid: string;
      expectedRevision: number;
    }) => Promise<RecordMutationResult>,
    confirmation?: RecordConfirmation
  ): boolean {
    if (
      workspaceReadBlocked.value ||
      workspaceTransitionLabel.value ||
      saveTimer !== null ||
      saveInFlight !== null ||
      pendingResave ||
      localMutationSeq !== lastSyncedMutationSeq ||
      !activeWorkspaceUid ||
      typeof lastSyncedRevision !== 'number' ||
      !lastSyncedSnapshot
    ) {
      return false;
    }
    const currentPayload = serializeWorkspace();
    const baselineCheckPayload: PersistedWorkspaceData = {
      ...currentPayload,
      [collectionKey]: lastSyncedSnapshot[collectionKey],
      idSequences: lastSyncedSnapshot.idSequences,
    };
    if (JSON.stringify(baselineCheckPayload) !== JSON.stringify(lastSyncedSnapshot)) {
      return false;
    }

    const sampleMode = isSampleMode.value;
    const expectedWorkspaceUid = activeWorkspaceUid;
    const expectedRevision = lastSyncedRevision;
    localMutationSeq += 1;
    analyticsChangeEpoch.value += 1;
    const sentSeq = localMutationSeq;
    document.documentElement.setAttribute('data-theme', theme.value);

    const run = (async (): Promise<boolean> => {
      try {
        const res = await execute({ sampleMode, expectedWorkspaceUid, expectedRevision });
        const resObj = res as RecordMutationResult & { ok?: boolean; error?: unknown };
        if (resObj && resObj.ok === false) {
          throw new Error(typeof resObj.error === 'string' && resObj.error ? resObj.error : '记录保存失败');
        }
        if (!resObj || resObj.workspaceUid !== expectedWorkspaceUid || !Number.isSafeInteger(resObj.revision) ||
            resObj.revision !== expectedRevision + 1) {
          throw new Error('记录保存回执无效，请重新同步工作区');
        }
        if (sampleMode !== isSampleMode.value || activeWorkspaceUid !== expectedWorkspaceUid) {
          return true;
        }
        saveError.value = '';
        if (typeof res?.revision === 'number') {
          lastSyncedRevision = res.revision;
        }
        if (confirmation) {
          recordConfirmations = recordConfirmations.filter((entry) => entry !== confirmation);
          showPreparedToast(confirmation.notification);
          currentPayload.notifications = [confirmation.notification, ...(currentPayload.notifications ?? [])].slice(0, 150);
        }
        if (localMutationSeq === sentSeq) {
          lastSyncedSnapshot = currentPayload;
          lastSyncedMutationSeq = sentSeq;
        } else {
          lastSyncedSnapshot = currentPayload;
          pendingResave = true;
        }
        return true;
      } catch {
        // A late failure belongs to its original workspace and must not trigger
        // a fallback save in a workspace that has since replaced it.
        if (sampleMode !== isSampleMode.value || activeWorkspaceUid !== expectedWorkspaceUid) {
          if (confirmation) recordConfirmations = recordConfirmations.filter((entry) => entry !== confirmation);
          const toastId = `toast-stale-save-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          const workspaceName = sampleMode ? '示例工作区' : '原工作区';
          toasts.value.push({ id: toastId, level: 'error', message: `${workspaceName}的记录未能保存，请切回后检查。` });
          setTimeout(() => { toasts.value = toasts.value.filter((entry) => entry.id !== toastId); }, 8000);
          return false;
        }
        // Fall back to full workspace save so concurrent revision conflicts resolve via 3-way merge.
        const ok = await executeSingleSave();
        if (ok) acknowledgeRecordConfirmations();
        return ok;
      }
    })();

    saveInFlight = run;
    void run.then((ok) => {
      if (saveInFlight === run) saveInFlight = null;
      analyticsChangeEpoch.value += 1;
      if (ok && (pendingResave || localMutationSeq !== lastSyncedMutationSeq) && !saveTimer && !saveInFlight) {
        void runSaveDrain();
      }
    });
    return true;
  }

  function hasUnsavedLocalChanges(): boolean {
    const snapshotDrifted =
      Boolean(lastSyncedSnapshot) && JSON.stringify(serializeWorkspace()) !== JSON.stringify(lastSyncedSnapshot);
    return (
      saveTimer !== null ||
      saveInFlight !== null ||
      pendingResave ||
      localMutationSeq !== lastSyncedMutationSeq ||
      snapshotDrifted
    );
  }

  async function handleExternalWorkspaceSync(info?: { sampleMode: boolean; revision?: number; workspaceUid?: string }): Promise<void> {
    if (info && Boolean(info.sampleMode) !== isSampleMode.value) return;
    if (workspaceTransitionLabel.value !== null) {
      pendingExternalChangeModes.add(isSampleMode.value ? 'sample' : 'prod');
      return;
    }
    // A failed read can leave an edit made during that read in memory. Never
    // start an ordinary auto-hydrate while blocked: recovery must validate the
    // workspace identity and merge this pending edit first.
    if (workspaceReadBlocked.value) {
      void retrySyncOrHydrate();
      return;
    }
    // A watcher also sees our own SQLite commit. Wait for its response before
    // comparing versions so it cannot trigger a save -> watch -> save loop.
    if (saveInFlight) await saveInFlight;
    if (info && Boolean(info.sampleMode) !== isSampleMode.value) return;
    if (workspaceTransitionLabel.value !== null) {
      pendingExternalChangeModes.add(isSampleMode.value ? 'sample' : 'prod');
      return;
    }
    if (workspaceReadBlocked.value) {
      void retrySyncOrHydrate();
      return;
    }
    if (info && info.workspaceUid && info.workspaceUid === activeWorkspaceUid &&
        typeof info.revision === 'number' && typeof lastSyncedRevision === 'number' && info.revision <= lastSyncedRevision) return;
    if (!workspaceReadBlocked.value && hasUnsavedLocalChanges()) {
      // Flush via serialized 3-way merge instead of clobbering unsaved or in-flight edits!
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      pendingResave = true;
      void runSaveDrain();
    } else {
      void hydrate(isSampleMode.value, { autoRefresh: true }).then((ok) => {
        if (ok) {
          pushToast('检测到外部 CLI 写入 SQLite，已自动刷新数据', 'info');
        }
      });
    }
  }

  function showProtectedSaveConflicts(): void {
    if (!protectedSaveConflicts.value.length || protectedConflictNamespace !== activeWorkspaceNamespace.value) return;
    const conflicts = JSON.parse(JSON.stringify(protectedSaveConflicts.value)) as ProtectedWorkspaceConflict[];
    const namespace = protectedConflictNamespace;
    const uid = activeWorkspaceUid;
    const labelValue = (value: unknown) => {
      const raw = typeof value === 'string' ? value : JSON.stringify(value);
      if (raw === undefined) return '（空）';
      return raw.length > 160 ? `${raw.slice(0, 160)}…` : raw;
    };
    const collectionNames: Record<string, string> = { contracts: '合同', meetings: '会议', notes: '笔记', reportSnapshots: '报告', workItems: '需求或任务', milestones: '里程碑' };
    const fieldNames: Record<string, string> = { name: '名称', code: '编号', version: '版本', projectId: '所属项目', direction: '收付款方向', vendor: '合作方', totalAmount: '金额', signDate: '签订日期', clauses: '合同条款', notesHtml: '会议纪要', transcriptSnippet: '会议转写', chapters: '会议章节', contentHtml: '笔记正文', reportContentHtml: '报告正文', contractRef: '合同条款关联', boundFolderPath: '已绑定目录', expectedFolderPath: '工作目录', contractId: '所属合同', contractModuleId: '合同功能模块', '$delete': '删除记录' };
    const labels = conflicts.map((conflict) => `${collectionNames[conflict.collection] || conflict.collection} ${conflict.id} / ${fieldNames[conflict.field] || conflict.field}（数据库：${labelValue(conflict.currentValue)}；本地待保存值：${labelValue(conflict.desktopValue)}）`);
    const removesRows = conflicts.some((conflict) => (conflict.field === 'clauses' || conflict.field === 'chapters') &&
      Array.isArray(conflict.baseValue) && Array.isArray(conflict.desktopValue) &&
      conflict.baseValue.length > conflict.desktopValue.length);
    if (conflicts.some((conflict) => conflict.currentRecordMissing)) {
      openConfirmDialog({
        title: '数据库中的记录已被删除',
        message: `${labels.join('；')}。本地修改仍保留，暂不能自动覆盖已删除记录。请保留草稿并检查数据库变化。`,
        confirmText: '知道了', onConfirm: () => undefined,
      });
      return;
    }
    openConfirmDialog({
      title: '发现并发修改',
      message: `以下字段同时被其他来源修改：${labels.join('；')}。确认后将使用本地待保存值覆盖冲突字段；其他未冲突的数据库修改会保留。${removesRows ? '本地已删除的条款或章节会被删除，即使其他来源修改过该条。' : ''}表单中之后输入的内容仍是草稿。取消会保留本地草稿和待保存内容。`,
      confirmText: '使用本地编辑并重试', danger: true,
      onConfirm: () => {
        if (activeWorkspaceNamespace.value !== namespace || activeWorkspaceUid !== uid || !lastSyncedSnapshot ||
            JSON.stringify(protectedSaveConflicts.value) !== JSON.stringify(conflicts)) {
          pushToast('工作区或冲突内容已变化，请重新检查', 'warn');
          return;
        }
        const live = serializeWorkspace() as unknown as Record<string, unknown>;
        const baseline = JSON.parse(JSON.stringify(lastSyncedSnapshot)) as Record<string, unknown>;
        const collectionUpdates: Array<{ collection: 'contracts' | 'meetings'; id: string; field: string; value: Record<string, unknown>[] }> = [];
        for (const conflict of conflicts) {
          const liveRecord = (live[conflict.collection] as Array<Record<string, unknown>> | undefined)?.find((entry) => entry.id === conflict.id);
          const baseRows = baseline[conflict.collection] as Array<Record<string, unknown>> | undefined;
          const baseRecord = baseRows?.find((entry) => entry.id === conflict.id);
          if (conflict.field === '$delete') {
            if (liveRecord || !baseRecord || !conflict.currentValue || typeof conflict.currentValue !== 'object') {
              pushToast('本地删除或冲突内容已变化，请重新保存后检查', 'warn');
              return;
            }
            baseRows![baseRows!.indexOf(baseRecord)] = conflict.currentValue as Record<string, unknown>;
            continue;
          }
          if (!liveRecord || !baseRecord || JSON.stringify(liveRecord[conflict.field]) !== JSON.stringify(conflict.desktopValue)) {
            pushToast('本地编辑已变化，请重新保存后检查最新冲突', 'warn');
            return;
          }
          if ((conflict.collection === 'contracts' && conflict.field === 'clauses') ||
              (conflict.collection === 'meetings' && conflict.field === 'chapters')) {
            const rebased = mergeGuardedCollection(conflict.baseValue, conflict.desktopValue, conflict.currentValue,
              conflict.field === 'clauses' ? 'no' : 'id');
            if (!rebased) {
              pushToast('条款或章节存在无法安全识别的重命名或重复编号，请保留草稿并人工核对', 'warn');
              return;
            }
            collectionUpdates.push({ collection: conflict.collection, id: conflict.id, field: conflict.field, value: rebased });
          }
          if (conflict.currentValue === undefined) delete baseRecord[conflict.field];
          else baseRecord[conflict.field] = conflict.currentValue;
        }
        for (const update of collectionUpdates) {
          const collection = update.collection === 'contracts' ? contracts.value : meetings.value;
          const target = collection.find((entry) => entry.id === update.id) as unknown as Record<string, unknown> | undefined;
          if (!target) return;
          target[update.field] = update.value;
        }
        lastSyncedSnapshot = baseline as unknown as PersistedWorkspaceData;
        protectedSaveConflicts.value = [];
        protectedConflictNamespace = '';
        void flushPendingPersistence().then((ok) => {
          if (!ok || activeWorkspaceNamespace.value !== namespace || activeWorkspaceUid !== uid || !lastSyncedSnapshot) return;
          const persisted = lastSyncedSnapshot as unknown as Record<string, unknown>;
          for (const conflict of conflicts) {
            const key = conflict.collection === 'notes' && conflict.field === 'contentHtml' ? `note-content:${conflict.id}`
              : conflict.collection === 'reportSnapshots' && conflict.field === 'reportContentHtml' ? `report-content:${conflict.id}`
              : conflict.collection === 'meetings' && conflict.field === 'notesHtml' ? `meeting-notes:${conflict.id}`
              : conflict.collection === 'meetings' && conflict.field === 'transcriptSnippet' ? `meeting-transcript:${conflict.id}` : '';
            if (!key) continue;
            const record = (persisted[conflict.collection] as Array<Record<string, unknown>> | undefined)?.find((entry) => entry.id === conflict.id);
            if (!record || JSON.stringify(record[conflict.field]) !== JSON.stringify(conflict.desktopValue)) continue;
            const draft = loadFormDraft<{ text?: string }>(key);
            const text = Array.isArray(conflict.desktopValue) ? conflict.desktopValue.join('\n') : conflict.desktopValue;
            // Never clear a draft that changed after the failed submission.
            if (typeof text === 'string' && draft?.text === text) clearFormDraft(key);
          }
        });
      },
    });
  }

  async function flushInspectorDrafts(): Promise<boolean> {
    const saved = await flushPendingFormDraftSaves();
    if (saved) inspectorDraftFlushEpoch.value += 1;
    return saved;
  }

  // The dev launcher and callers wait for ALL queued & in-flight saves (including post-merge follow-up saves) to settle.
  async function flushPendingPersistence(): Promise<boolean> {
    if (workspaceReadBlocked.value) {
      return false;
    }
    if (!(await flushInspectorDrafts())) return false;
    while (true) {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
        pendingResave = true;
      }
      if (saveInFlight) {
        const ok = await saveInFlight;
        if (!ok) return false;
        continue;
      }
      if (pendingResave || localMutationSeq !== lastSyncedMutationSeq) {
        const ok = await runSaveDrain();
        if (!ok) return false;
        continue;
      }
      break;
    }
    return !saveError.value && await flushInspectorDrafts();
  }

  async function hydrate(sampleMode = false, options?: { autoRefresh?: boolean }): Promise<boolean> {
    if (!options?.autoRefresh && hasHydratedOnce && !workspaceTransitionLabel.value && hasUnsavedLocalChanges()) {
      const snapshotDrifted =
        Boolean(lastSyncedSnapshot) && JSON.stringify(serializeWorkspace()) !== JSON.stringify(lastSyncedSnapshot);
      if (snapshotDrifted && localMutationSeq === lastSyncedMutationSeq) {
        pendingResave = true;
      }
      const flushed = await flushPendingPersistence();
      if (!flushed) {
        pushToast('存在尚未成功保存的本地修改，已阻止重新读取覆盖内存', 'error');
        return false;
      }
    }

    const startSeq = localMutationSeq;
    const startTransitionEpoch = workspaceTransitionEpoch;
    const startReadEpoch = successfulDesktopReadEpoch;
    const startWorkspaceUid = activeWorkspaceUid;
    const refreshIfStillCurrent = () => {
      if (isSampleMode.value !== sampleMode || activeWorkspaceUid !== startWorkspaceUid) return;
      if (workspaceTransitionLabel.value !== null) pendingExternalChangeModes.add(sampleMode ? 'sample' : 'prod');
      else void handleExternalWorkspaceSync();
    };
    if (window.desktop?.loadWorkspace) {
      let loaded: Awaited<ReturnType<NonNullable<Window['desktop']>['loadWorkspace']>>;
      try {
        loaded = await window.desktop.loadWorkspace({ sampleMode });
      } catch (err) {
        if (options?.autoRefresh && (workspaceTransitionEpoch !== startTransitionEpoch ||
            successfulDesktopReadEpoch !== startReadEpoch || isSampleMode.value !== sampleMode ||
            activeWorkspaceUid !== startWorkspaceUid)) {
          if (workspaceTransitionEpoch !== startTransitionEpoch && successfulDesktopReadEpoch === startReadEpoch) {
            refreshIfStillCurrent();
          }
          return false;
        }
        const msg = err instanceof Error ? err.message : '读取数据库失败';
        if (!hasHydratedOnce || isSampleMode.value === sampleMode) {
          workspaceReadBlocked.value = true;
        }
        saveError.value = `读取 SQLite 数据库失败：${msg}（已保留当前工作区状态，阻止覆盖原库）`;
        pushToast(saveError.value, 'error');
        return false;
      }

      // A refresh begun before a workspace transition must not apply after it,
      // even if the user has already switched back to the same workspace UID.
      if (options?.autoRefresh && (workspaceTransitionEpoch !== startTransitionEpoch ||
          isSampleMode.value !== sampleMode || activeWorkspaceUid !== startWorkspaceUid)) {
        refreshIfStillCurrent();
        return false;
      }
      if (options?.autoRefresh && successfulDesktopReadEpoch !== startReadEpoch) {
        const data = loaded.data as { workspaceUid?: unknown; revision?: unknown } | null;
        // A later refresh has already committed. Only apply this response if it
        // proves it contains a newer revision of the same workspace.
        if (loaded.migrationError) return false;
        if (!data || data.workspaceUid !== activeWorkspaceUid ||
            typeof data.revision !== 'number' || typeof lastSyncedRevision !== 'number') {
          refreshIfStillCurrent();
          return false;
        }
        if (data.revision <= lastSyncedRevision) return false;
      }

      // Another refresh may have failed while this read was in flight. Its
      // result must not bypass blocked-workspace recovery and overwrite edits.
      if (options?.autoRefresh && workspaceReadBlocked.value) {
        if (workspaceTransitionLabel.value === null) {
          void retrySyncOrHydrate();
        } else {
          pendingExternalChangeModes.add(isSampleMode.value ? 'sample' : 'prod');
        }
        return false;
      }

      if (
        options?.autoRefresh &&
        (workspaceTransitionLabel.value !== null ||
          localMutationSeq !== startSeq ||
          saveTimer !== null ||
          saveInFlight !== null)
      ) {
        // Local edits or transition started while external auto-refresh was in-flight; merge via save drain instead of overwriting!
        if (workspaceTransitionLabel.value === null && !workspaceReadBlocked.value) {
          void runSaveDrain();
        }
        return false;
      }

      if (!listenersBound) {
        listenersBound = true;
        window.desktop.onExternalWorkspaceChange?.((info) => {
          const eventMode: 'prod' | 'sample' = info?.sampleMode ? 'sample' : 'prod';
          if (workspaceTransitionLabel.value !== null) {
            pendingExternalChangeModes.add(eventMode);
            return;
          }
          if (Boolean(info?.sampleMode) !== isSampleMode.value) return;
          void handleExternalWorkspaceSync(info);
        });
        window.desktop.onProjectDirChanged?.((info) => {
          if (workspaceTransitionLabel.value !== null || workspaceReadBlocked.value) return;
          void syncProjectFilesFromDisk(info.projectId);
        });
      }

      const loadedAny = loaded as typeof loaded & {
        migrationError?: string;
        workspaceUid?: unknown;
      };
      const migErr =
        !sampleMode && typeof loadedAny.migrationError === 'string' && loadedAny.migrationError.trim()
          ? loadedAny.migrationError.trim()
          : '';

      if (migErr) {
        if (hasHydratedOnce) {
          if (!isSampleMode.value) {
            workspaceReadBlocked.value = true;
            if (loaded.storagePath) storagePath.value = loaded.storagePath;
            backups.value = Array.isArray(loaded.backups) ? loaded.backups : [];
          }
          saveError.value = migErr;
          pushToast(migErr, 'error');
          return false;
        }
        isSampleMode.value = false;
        workspaceReadBlocked.value = true;
        const emptyUid = makeLocalWorkspaceUid();
        activeWorkspaceUid = emptyUid;
        if (!options?.autoRefresh) {
          try {
            await hydrateDraftsFromDesktop();
          } catch {
            // Ignore transient draft cache hydration error
          }
        }
        if (loaded.storagePath) storagePath.value = loaded.storagePath;
        backups.value = Array.isArray(loaded.backups) ? loaded.backups : [];
        setActiveDraftNamespace(`prod:${emptyUid}`);
        applyWorkspaceData(createEmptyWorkspace());
        activeWorkspaceNamespace.value = getActiveDraftNamespace();
        activeWorkspaceUid = emptyUid;
        lastSyncedRevision = undefined;
        lastSyncedSnapshot = null;
        lastSyncedMutationSeq = localMutationSeq;
        saveError.value = migErr;
        pushToast(migErr, 'error');
        hasHydratedOnce = true;
        return false;
      }

      // Atomically commit mode switch after loadWorkspace succeeded without migrationError
      isSampleMode.value = sampleMode;
      workspaceReadBlocked.value = false;
      if (loaded.storagePath) storagePath.value = loaded.storagePath;
      backups.value = Array.isArray(loaded.backups) ? loaded.backups : [];
      saveError.value = '';

      const loadedRootUid =
        typeof loadedAny.workspaceUid === 'string' && loadedAny.workspaceUid.trim()
          ? loadedAny.workspaceUid.trim()
          : '';

      if (loaded.data && typeof loaded.data === 'object') {
        const wsData = loaded.data as Partial<PersistedWorkspaceData> & {
          revision?: number;
          workspaceUid?: string;
        };
        const resolvedUid =
          typeof wsData.workspaceUid === 'string' && wsData.workspaceUid.trim()
            ? wsData.workspaceUid.trim()
            : loadedRootUid || makeLocalWorkspaceUid();
        if (hasHydratedOnce && (resolvedUid !== activeWorkspaceUid ||
            (typeof lastSyncedRevision === 'number' && wsData.revision !== lastSyncedRevision))) inspectorPeopleEpoch.value += 1;
        if (resolvedUid !== activeWorkspaceUid) selectedNoteId.value = '';
        activeWorkspaceUid = resolvedUid;
        if (!options?.autoRefresh) {
          try {
            await hydrateDraftsFromDesktop();
          } catch {
            // Ignore transient draft cache hydration error
          }
        }
        syncDraftNamespaceForActiveWorkspace(sampleMode, resolvedUid, true);
        applyWorkspaceData(wsData);
        activeWorkspaceNamespace.value = getActiveDraftNamespace();
        activeWorkspaceUid = resolvedUid;
        lastSyncedRevision = typeof wsData.revision === 'number' ? wsData.revision : undefined;
        lastSyncedSnapshot = serializeWorkspace();
        lastSyncedMutationSeq = localMutationSeq;
        hasHydratedOnce = true;
        // Watch all active projects with bound root paths for live external file changes
        if (window.desktop?.watchProjectDir) {
          for (const p of projects.value) {
            if (!p.archived && p.rootPath) {
              void window.desktop.watchProjectDir(p.id, p.rootPath);
            }
          }
        }
        successfulDesktopReadEpoch += 1;
        return true;
      }

      // Empty DB: initialize with sample seed ONLY when in sampleMode, otherwise clean empty production DB
      const fresh = sampleMode ? createSeedWorkspace() : createEmptyWorkspace();
      const freshUid = loadedRootUid || makeLocalWorkspaceUid();
      activeWorkspaceUid = freshUid;
      if (!options?.autoRefresh) {
        try {
          await hydrateDraftsFromDesktop();
        } catch {
          // Ignore transient draft cache hydration error
        }
      }
      syncDraftNamespaceForActiveWorkspace(sampleMode, freshUid, true);
      applyWorkspaceData(fresh);
      activeWorkspaceNamespace.value = getActiveDraftNamespace();
      activeWorkspaceUid = freshUid;
      lastSyncedRevision = undefined;
      lastSyncedSnapshot = null;
      hasHydratedOnce = true;
      persist({ allowDuringTransition: true });
      await flushPendingPersistence();
      successfulDesktopReadEpoch += 1;
      return true;
    }

    // Browser preview has its own storage and is unavailable in production builds.
    if (!previewWorkspaceStorage) {
      workspaceReadBlocked.value = true;
      saveError.value = '桌面数据库不可用，请在 PM Book 桌面应用中打开';
      pushToast(saveError.value, 'error');
      return false;
    }
    if (hasHydratedOnce) inspectorPeopleEpoch.value += 1;
    isSampleMode.value = sampleMode;
    workspaceReadBlocked.value = false;
    if (!options?.autoRefresh) {
      try {
        await hydrateDraftsFromDesktop();
      } catch {
        // Ignore transient draft cache hydration error
      }
    }
    try {
      const raw = previewWorkspaceStorage.get(sampleMode);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceData> & {
          workspaceUid?: string;
        };
        const resolvedUid =
          typeof parsed.workspaceUid === 'string' && parsed.workspaceUid.trim()
            ? parsed.workspaceUid.trim()
            : makeLocalWorkspaceUid();
        activeWorkspaceUid = resolvedUid;
        syncDraftNamespaceForActiveWorkspace(sampleMode, resolvedUid, true);
        applyWorkspaceData(parsed);
        activeWorkspaceNamespace.value = getActiveDraftNamespace();
        activeWorkspaceUid = resolvedUid;
        lastSyncedSnapshot = serializeWorkspace();
        lastSyncedMutationSeq = localMutationSeq;
        saveError.value = '';
        hasHydratedOnce = true;
        return true;
      }
    } catch {
      // Ignore corrupt browser preview localStorage and fall back to fresh workspace
    }
    const fresh = sampleMode ? createSeedWorkspace() : createEmptyWorkspace();
    const freshUid = makeLocalWorkspaceUid();
    activeWorkspaceUid = freshUid;
    syncDraftNamespaceForActiveWorkspace(sampleMode, freshUid, true);
    applyWorkspaceData(fresh);
    activeWorkspaceNamespace.value = getActiveDraftNamespace();
    activeWorkspaceUid = freshUid;
    saveError.value = '';
    hasHydratedOnce = true;
    persist({ allowDuringTransition: true });
    await flushPendingPersistence();
    return true;
  }

  async function flushUnsavedBeforeTransition(actionLabel: string): Promise<boolean> {
    if (!hasUnsavedLocalChanges()) return true;
    if (workspaceReadBlocked.value) {
      pushToast(`当前工作区存在尚未保存的修改，请先恢复读取，已中止${actionLabel}`, 'error');
      return false;
    }
    const snapshotDrifted =
      Boolean(lastSyncedSnapshot) && JSON.stringify(serializeWorkspace()) !== JSON.stringify(lastSyncedSnapshot);
    if (snapshotDrifted && localMutationSeq === lastSyncedMutationSeq) {
      pendingResave = true;
    }
    const flushed = await flushPendingPersistence();
    if (!flushed) {
      pushToast(`当前工作区存在尚未成功保存的修改，已中止${actionLabel}以防丢失未保存内容`, 'error');
      return false;
    }
    return true;
  }

  async function runWorkspaceTransition<T>(
    label: string,
    fn: () => Promise<T>,
    fallbackValue: T,
    options?: { recoverBlockedUnsaved?: boolean }
  ): Promise<T> {
    if (workspaceTransitionLabel.value !== null) {
      pushToast(`正在${workspaceTransitionLabel.value}，请等待完成后再执行${label}`, 'warn');
      return fallbackValue;
    }
    workspaceTransitionEpoch += 1;
    workspaceTransitionLabel.value = label;
    let finishTransition!: () => void;
    const done = new Promise<void>((resolve) => { finishTransition = resolve; });
    transitionDone = done;
    try {
      if (!(await flushInspectorDrafts())) {
        pushToast(`草稿尚未成功保存，已中止${label}`, 'error');
        return fallbackValue;
      }
      while (inFlightPhysicalFileOps.size > 0) {
        await Promise.allSettled([...inFlightPhysicalFileOps]);
      }
      if (!(options?.recoverBlockedUnsaved && workspaceReadBlocked.value) && !(await flushUnsavedBeforeTransition(label))) {
        return fallbackValue;
      }
      if (!workspaceReadBlocked.value && hasUnsavedLocalChanges()) {
        const secondFlush = await flushPendingPersistence();
        if (!secondFlush) {
          pushToast(`当前工作区存在尚未成功保存的修改，已中止${label}以防丢失未保存内容`, 'error');
          return fallbackValue;
        }
      }
      return await fn();
    } finally {
      workspaceTransitionLabel.value = null;
      if (transitionDone === done) transitionDone = null;
      finishTransition();
      const landedMode: 'prod' | 'sample' = isSampleMode.value ? 'sample' : 'prod';
      const shouldReplayExternal = pendingExternalChangeModes.has(landedMode);
      pendingExternalChangeModes.clear();
      if (shouldReplayExternal) {
        void handleExternalWorkspaceSync();
      }
    }
  }

  async function retrySyncOrHydrate(): Promise<boolean> {
    if (workspaceTransitionLabel.value !== null) {
      return false;
    }
    if (pendingCommittedNoteRemap) {
      if (saveInFlight) await saveInFlight;
      const mode = isSampleMode.value;
      const uid = activeWorkspaceUid;
      let currentRevision: number | undefined;
      try {
        const loaded = await window.desktop?.loadWorkspace?.({ sampleMode: mode });
        const data = loaded?.data as { workspaceUid?: unknown; revision?: unknown } | undefined;
        if (!data || data.workspaceUid !== uid || loaded?.migrationError || mode !== isSampleMode.value) {
          throw new Error('工作区身份已变化，无法安全恢复');
        }
        currentRevision = typeof data.revision === 'number' ? data.revision : undefined;
      } catch {
        saveError.value = '无法确认原工作区身份，已提交的笔记和本地草稿仍保留';
        return false;
      }
      const finish = pendingCommittedNoteRemap;
      workspaceReadBlocked.value = false;
      if (!finish()) return false;
      pendingCommittedNoteRemap = null;
      saveError.value = '';
      acknowledgeRecordConfirmations();
      if ((pendingResave || localMutationSeq !== lastSyncedMutationSeq) && !(await flushPendingPersistence())) return false;
      if (currentRevision !== undefined && lastSyncedRevision !== undefined && currentRevision > lastSyncedRevision) {
        if (!(await hydrate(mode, { autoRefresh: true }))) return false;
      }
      pushToast('已恢复已提交的笔记编号和草稿', 'success');
      return true;
    }
    if (workspaceReadBlocked.value && hasUnsavedLocalChanges()) {
      return await runWorkspaceTransition('恢复工作区', async () => {
        const load = window.desktop?.loadWorkspace;
        if (!load || !lastSyncedSnapshot || typeof lastSyncedRevision !== 'number' || !activeWorkspaceUid) {
          pushToast('无法安全确认原工作区身份或基线，未保存的修改仍保留在内存中', 'error');
          return false;
        }
        const mode = isSampleMode.value;
        const uid = activeWorkspaceUid;
        try {
          const loaded = await load({ sampleMode: mode });
          const details = loaded as typeof loaded & { workspaceUid?: unknown };
          const data = loaded.data && typeof loaded.data === 'object'
            ? loaded.data as { workspaceUid?: unknown }
            : null;
          const readUid = typeof data?.workspaceUid === 'string' && data.workspaceUid.trim()
            ? data.workspaceUid.trim()
            : typeof details.workspaceUid === 'string' ? details.workspaceUid.trim() : '';
          if (loaded.migrationError || !data || !readUid || readUid !== uid || mode !== isSampleMode.value) {
            throw new Error(loaded.migrationError || '数据库身份发生变化，无法将未保存编辑写入其他工作区');
          }
          // The transition lock prevents further edits while the existing
          // SQLite three-way merge reconciles the saved baseline and current
          // disk revision. Do not apply the freshly read snapshot directly.
          if (saveInFlight) await saveInFlight;
          workspaceReadBlocked.value = false;
          saveError.value = '';
          pendingResave = true;
          const saved = await flushPendingPersistence();
          if (!saved) {
            workspaceReadBlocked.value = true;
            return false;
          }
          pushToast('数据库读取已恢复，未保存的修改已安全合并', 'success');
          return true;
        } catch (err) {
          workspaceReadBlocked.value = true;
          const msg = err instanceof Error ? err.message : '数据库读取失败';
          saveError.value = `恢复工作区失败：${msg}（未保存的修改仍保留在内存中）`;
          pushToast(saveError.value, 'error');
          return false;
        }
      }, false, { recoverBlockedUnsaved: true });
    }
    if (!workspaceReadBlocked.value && hasUnsavedLocalChanges()) {
      const snapshotDrifted =
        Boolean(lastSyncedSnapshot) && JSON.stringify(serializeWorkspace()) !== JSON.stringify(lastSyncedSnapshot);
      if (snapshotDrifted && localMutationSeq === lastSyncedMutationSeq) {
        pendingResave = true;
      }
      const saved = await flushPendingPersistence();
      if (!saved) {
        pushToast(
          '当前仍有未成功保存的本地修改，为防止丢失已阻止重新读取覆盖内存，请先检查磁盘空间或权限后再试',
          'error'
        );
        return false;
      }
      saveError.value = '';
      return await runWorkspaceTransition(
        '刷新工作区',
        async () => await hydrate(isSampleMode.value),
        false
      );
    }
    return await runWorkspaceTransition(
      '重新读取数据库',
      async () => await hydrate(isSampleMode.value),
      false
    );
  }

  // Isolated Sample Workspace — NEVER overwrites real pmbook.db!
  async function enterSampleWorkspace(): Promise<void> {
    await runWorkspaceTransition(
      '切换到示例工作区',
      async () => {
        const ok = await hydrate(true);
        if (!ok) return;
        inspector.value = null;
        pushToast('已切换到隔离示例工作区（真实数据完好保留，随时可一键切回）', 'info');
      },
      undefined
    );
  }

  async function exitSampleWorkspace(): Promise<void> {
    await runWorkspaceTransition(
      '切回正式工作区',
      async () => {
        const ok = await hydrate(false);
        if (!ok) return;
        inspector.value = null;
        pushToast('已切回你的真实生产工作区', 'success');
      },
      undefined
    );
  }

  const loadSampleWorkspace = enterSampleWorkspace;

  function supplementSampleTimeline(): boolean {
    if (!isSampleMode.value || !ensureWorkspaceWritable()) {
      if (!isSampleMode.value) pushToast('只能在示例工作区补充示例数据', 'warn');
      return false;
    }
    const seed = createSeedWorkspace();
    const expectedProject = seed.projects.find((p) => p.id === 'P-001');
    const project = projects.value.find((p) => p.id === 'P-001');
    const expectedContract = seed.contracts.find((c) => c.id === 'CT-001');
    const contract = contracts.value.find((c) => c.id === 'CT-001');
    const expectedParent = seed.workItems.find((item) => item.id === 'WI-001');
    const parent = workItems.value.find((item) => item.id === 'WI-001');
    const requiredModules = ['MOD-001', 'MOD-001-01', 'MOD-001-02', 'MOD-003', 'MOD-003-01'];
    const requiredPeople = ['U-ME', 'U-01', 'U-03', 'U-04', 'U-05'];
    const modulesMatch = requiredModules.every((id) => {
      const expected = expectedContract?.modules?.find((m) => m.id === id);
      const actual = contract?.modules?.find((m) => m.id === id);
      return expected && actual && actual.contractId === expected.contractId && actual.parentId === expected.parentId && actual.name === expected.name && actual.code === expected.code;
    });
    const peopleMatch = requiredPeople.every((id) => {
      const expected = seed.people.find((person) => person.id === id);
      const actual = people.value.find((person) => person.id === id);
      return expected && actual && expected.name === actual.name;
    });
    if (!project || !expectedProject || project.name !== expectedProject.name || project.code !== expectedProject.code ||
        !contract || !expectedContract || contract.projectId !== expectedContract.projectId || contract.name !== expectedContract.name || contract.code !== expectedContract.code ||
        !parent || !expectedParent || parent.projectId !== expectedParent.projectId || parent.title !== expectedParent.title || parent.type !== '需求' ||
        !modulesMatch || !peopleMatch) {
      pushToast('原示例项目、合同、模块、需求或人员已缺失或发生变化，未补充示例，请核对现有数据', 'warn');
      return false;
    }
    let added = 0;
    const projectsWithNewWorklogs = new Set<string>();
    for (const item of seed.workItems.filter((entry) => entry.sampleFixtureKey)) {
      if (workItems.value.some((entry) => entry.sampleFixtureKey === item.sampleFixtureKey)) continue;
      // An orphaned historical worklog must not accidentally become linked to
      // a newly created fixture simply because its old item ID was reused.
      const reservedItemIds = [...workItems.value.map((entry) => entry.id), ...worklogs.value.map((entry) => entry.itemId).filter(Boolean)];
      const copy = { ...item, id: allocateId('WI', reservedItemIds), activities: item.activities.map((entry) => ({ ...entry })) };
      const worklogIdMap = new Map<string, string>();
      for (const log of seed.worklogs.filter((entry) => entry.itemId === item.id && entry.sampleFixtureKey)) {
        // Never recreate or rewrite an existing fixture worklog: it may have
        // been edited by the user or left as history after deleting its item.
        if (worklogs.value.some((entry) => entry.sampleFixtureKey === log.sampleFixtureKey)) continue;
        const id = allocateId('WL', worklogs.value.map((entry) => entry.id));
        worklogs.value.push({ ...log, id, itemId: copy.id });
        if (log.projectId) projectsWithNewWorklogs.add(log.projectId);
        worklogIdMap.set(log.id, id);
        added += 1;
      }
      copy.activities = copy.activities
        .filter((entry) => !entry.worklogId || worklogIdMap.has(entry.worklogId))
        .map((entry) => entry.worklogId ? { ...entry, worklogId: worklogIdMap.get(entry.worklogId)! } : entry);
      const itemById = new Map(workItems.value.map((entry) => [entry.id, entry]));
      itemById.set(copy.id, copy);
      copy.expectedFolderPath = computeExpectedWorkItemRelativeDir(copy, itemById, contracts.value);
      workItems.value.push(copy);
      added += 1;
    }
    for (const milestone of (seed.milestones ?? []).filter((entry) => entry.sampleFixtureKey)) {
      if (milestones.value.some((entry) => entry.sampleFixtureKey === milestone.sampleFixtureKey)) continue;
      milestones.value.push({ ...milestone, id: allocateId('MS', milestones.value.map((entry) => entry.id)) });
      added += 1;
    }
    // Supplement only explicitly identified sample meetings. Reserve IDs
    // referenced by history as well as live meetings so a new fixture cannot
    // accidentally claim an orphaned worklog or meeting source.
    const reservedMeetingIds = new Set<string>([
      ...meetings.value.map((meeting) => meeting.id),
      ...worklogs.value.map((log) => log.meetingId ?? ''),
      ...workItems.value.flatMap((item) => (item.sources ?? []).filter((source) => source.type === '会议原文' || source.type === '会议关联').map((source) => source.refId)),
    ].filter(Boolean));
    const sampleSeries = seed.meetings.find((meeting) => meeting.sampleFixtureKey === 'meeting-weekly-v1');
    const sampleCancelled = seed.meetings.find((meeting) => meeting.sampleFixtureKey === 'meeting-weekly-cancel-v1');
    const hasSampleSeries = meetings.value.some((meeting) => meeting.sampleFixtureKey === 'meeting-weekly-v1');
    const hasSampleCancelled = meetings.value.some((meeting) => meeting.sampleFixtureKey === 'meeting-weekly-cancel-v1');
    // Never rewrite a pre-existing series or attach a stale orphan to it.
    if (sampleSeries && sampleCancelled?.occurrenceDate && !hasSampleSeries && !hasSampleCancelled) {
      let id = allocateId('MTG', [...reservedMeetingIds]);
      while (reservedMeetingIds.has(`${id}@${sampleCancelled.occurrenceDate}`)) {
        reservedMeetingIds.add(id);
        id = allocateId('MTG', [...reservedMeetingIds]);
      }
      const copy = JSON.parse(JSON.stringify(sampleSeries)) as Meeting;
      copy.id = id;
      const cancelled = JSON.parse(JSON.stringify(sampleCancelled)) as Meeting;
      cancelled.id = `${id}@${sampleCancelled.occurrenceDate}`;
      cancelled.seriesId = id;
      meetings.value.push(copy, cancelled);
      reservedMeetingIds.add(copy.id);
      reservedMeetingIds.add(cancelled.id);
      added += 2;
    }
    const sampleSingle = seed.meetings.find((meeting) => meeting.sampleFixtureKey === 'meeting-tomorrow-v1');
    if (sampleSingle && !meetings.value.some((meeting) => meeting.sampleFixtureKey === sampleSingle.sampleFixtureKey)) {
      const copy = JSON.parse(JSON.stringify(sampleSingle)) as Meeting;
      copy.id = allocateId('MTG', [...reservedMeetingIds]);
      meetings.value.push(copy);
      added += 1;
    }
    // Only attach the pre-existing, recognizable sample note to the matching
    // sample meeting. Never replace the note's title, body, or other links.
    const expectedNote = seed.notes?.find((note) => note.id === 'NOTE-001');
    const existingNote = notes.value.find((note) => note.id === 'NOTE-001');
    const expectedMeeting = seed.meetings.find((meeting) => meeting.id === 'MTG-001');
    const existingMeeting = meetings.value.find((meeting) => meeting.id === 'MTG-001');
    if (expectedNote && existingNote && expectedMeeting && existingMeeting &&
        existingNote.title === expectedNote.title && existingNote.projectId === expectedNote.projectId &&
        existingMeeting.title === expectedMeeting.title && existingMeeting.projectId === expectedMeeting.projectId &&
        !existingNote.linkedMeetingIds?.includes(existingMeeting.id)) {
      existingNote.linkedMeetingIds = [...(existingNote.linkedMeetingIds ?? []), existingMeeting.id];
      added += 1;
    }
    // Keep the existing derived project cache in sync with the same actual
    // hours policy used by normal worklog creation; plans are excluded.
    for (const projectId of projectsWithNewWorklogs) syncProjectUsedDays(projectId);
    if (added) persist();
    pushToast(added ? `已补充 ${added} 条示例任务、会议、笔记关联、工时和节点` : '示例任务、会议、工时与节点已存在，无需重复添加', 'success');
    return true;
  }

  async function clearToEmptyWorkspace(): Promise<void> {
    await runWorkspaceTransition(
      '备份并清空工作区',
      async () => {
        const targetSample = isSampleMode.value;
        const empty = createEmptyWorkspace();
        if (window.desktop?.resetWorkspace) {
          try {
            const resetFn = window.desktop.resetWorkspace as unknown as (opts: {
              sampleMode: boolean;
              emptyWorkspace?: PersistedWorkspaceData;
            }) => Promise<{ ok?: boolean; error?: string } | boolean | void>;
            const res = await resetFn({ sampleMode: targetSample, emptyWorkspace: empty });
            if (res === false || (res && typeof res === 'object' && 'ok' in res && res.ok === false)) {
              const errMsg =
                res && typeof res === 'object' && 'error' in res && typeof res.error === 'string' && res.error
                  ? res.error
                  : '备份或清空数据库失败，已中止清空并保留原有数据';
              pushToast(errMsg, 'error');
              return;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : '';
            pushToast(
              msg
                ? `备份或清空数据库失败（${msg}），已中止清空并保留原有数据`
                : '备份或清空数据库失败，已中止清空并保留原有数据',
              'error'
            );
            return;
          }
          pendingResave = false;
          const ok = await hydrate(targetSample);
          if (!ok) return;
          inspector.value = null;
          selectedMeetingId.value = meetings.value[0]?.id ?? '';
          selectedContractId.value = contracts.value[0]?.id ?? '';
          pushToast(targetSample ? '已重置示例工作区' : '已自动备份旧库并清空为纯净生产工作区', 'warn');
          return;
        }

        if (!previewWorkspaceStorage) {
          pushToast('桌面数据库不可用，无法清空工作区', 'error');
          return;
        }
        workspaceReadBlocked.value = false;
        saveError.value = '';
        const nextUid = makeLocalWorkspaceUid();
        activeWorkspaceUid = nextUid;
        syncDraftNamespaceForActiveWorkspace(targetSample, nextUid, true);
        applyWorkspaceData(empty);
        activeWorkspaceNamespace.value = getActiveDraftNamespace();
        activeWorkspaceUid = nextUid;
        inspector.value = null;
        selectedMeetingId.value = '';
        selectedContractId.value = '';
        previewWorkspaceStorage.remove(targetSample);
        persist({ allowDuringTransition: true });
        await flushPendingPersistence();
        pushToast(targetSample ? '已重置示例工作区' : '已自动备份旧库并清空为纯净生产工作区', 'warn');
      },
      undefined
    );
  }

  const resetDemoData = clearToEmptyWorkspace;

  async function exportBackup(): Promise<void> {
    if (!ensureWorkspaceWritable()) return;
    if (isSampleMode.value) {
      pushToast('当前处于示例隔离工作区，为保护正式库数据请先切回正式工作区后再执行此操作', 'warn');
      return;
    }
    if (!window.desktop?.exportDatabaseBackup) {
      pushToast('仅桌面端支持导出 SQLite 数据库备份', 'warn');
      return;
    }
    const res = await window.desktop.exportDatabaseBackup();
    if (res) {
      backups.value = res.backups;
      pushToast(`已导出 SQLite 备份至 ${res.filePath}`, 'success');
    }
  }

  async function migrateDatabaseDirectory(): Promise<void> {
    if (isSampleMode.value) {
      pushToast('当前处于示例隔离工作区，为保护正式库数据请先切回正式工作区后再执行此操作', 'warn');
      return;
    }
    const migrateFn = window.desktop?.migrateDbDir;
    if (!migrateFn) {
      pushToast('仅桌面端支持迁移 SQLite 数据库位置', 'warn');
      return;
    }
    await runWorkspaceTransition(
      '迁移数据库目录',
      async () => {
        try {
          const res = await migrateFn();
          if (res?.migrated) {
            storagePath.value = res.dbPath;
            const ok = await hydrate(false);
            if (res.dbPath) {
              storagePath.value = res.dbPath;
            }
            if (ok) {
              pushToast(`数据库已安全迁移至：${res.dbPath}`, 'success');
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : '迁移数据库失败';
          pushToast(msg, 'error');
        }
      },
      undefined
    );
  }

  async function switchHomeDirectory(mode: 'move' | 'use'): Promise<void> {
    const switchFn = window.desktop?.switchHome;
    if (!switchFn) {
      pushToast('仅桌面端支持切换完整数据目录', 'warn');
      return;
    }
    await runWorkspaceTransition('切换完整数据目录', async () => {
      try { await switchFn(mode); }
      catch (error) { pushToast(error instanceof Error ? error.message : '数据目录切换失败', 'error'); }
    }, undefined);
  }

  async function importDatabase(
    explicitPath?: string,
    options?: { allowRestoreMissingCustomDb?: boolean }
  ): Promise<boolean> {
    if (isSampleMode.value) {
      pushToast('当前处于示例隔离工作区，为保护正式库数据请先切回正式工作区后再执行此操作', 'warn');
      return false;
    }
    const fn = (
      typeof window !== 'undefined'
        ? (window.desktop as Record<string, unknown> | undefined)?.importDatabase
        : undefined
    ) as
      | ((
          pathOverride?: string,
          opts?: { allowRestoreMissingCustomDb?: boolean }
        ) => Promise<{ ok?: boolean; error?: string; dbPath?: string } | boolean | null | void>)
      | undefined;
    if (typeof fn !== 'function') {
      pushToast('仅桌面端支持导入数据库', 'warn');
      return false;
    }
    return runWorkspaceTransition(
      '导入并替换数据库',
      async () => {
        try {
          const res = options !== undefined ? await fn(explicitPath, options) : await fn(explicitPath);
          if (res === null || res === undefined || res === false) {
            return false;
          }
          if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
            const errMsg = typeof res.error === 'string' && res.error ? res.error : '导入数据库失败';
            saveError.value = errMsg;
            pushToast(errMsg, 'error');
            return false;
          }
          pendingResave = false;
          saveError.value = '';
          const ok = await hydrate(false);
          if (!ok) return false;
          inspector.value = null;
          selectedMeetingId.value = meetings.value[0]?.id ?? '';
          selectedContractId.value = contracts.value[0]?.id ?? '';
          pushToast('已导入数据库并刷新工作区', 'success');
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '导入数据库失败';
          saveError.value = msg;
          pushToast(msg, 'error');
          return false;
        }
      },
      false
    );
  }

  async function searchFts(query: string, projectId?: string, limit?: number): Promise<FtsSearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed || !window.desktop?.searchWorkspaceFts) return [];
    return await window.desktop.searchWorkspaceFts({
      query: trimmed,
      ...(projectId ? { projectId } : {}),
      ...(limit !== undefined ? { limit } : {}),
      sampleMode: isSampleMode.value,
    });
  }

  async function getAnalyticsSummary(options?: AnalyticsQueryInput): Promise<WorkspaceAnalyticsSummary | null> {
    if (!window.desktop?.getAnalyticsSummary) return null;
    return await window.desktop.getAnalyticsSummary({
      ...(options ?? {}),
      sampleMode: isSampleMode.value,
    });
  }

  function isAnalyticsSnapshotCurrent(workspaceUid?: string, revision?: number): boolean {
    return Boolean(workspaceUid && workspaceUid === activeWorkspaceUid &&
      typeof revision === 'number' && revision === lastSyncedRevision && lastSyncedSnapshot &&
      !workspaceReadBlocked.value && !workspaceTransitionLabel.value &&
      saveTimer === null && saveInFlight === null && !pendingResave &&
      localMutationSeq === lastSyncedMutationSeq);
  }

  /** Only issue a media write against a fully persisted workspace revision. */
  function getPersistedWorkspaceVersion(): { workspaceUid: string; revision: number } | null {
    return isAnalyticsSnapshotCurrent(activeWorkspaceUid, lastSyncedRevision)
      ? { workspaceUid: activeWorkspaceUid, revision: lastSyncedRevision! }
      : null;
  }

  function setHoursPerDay(val: number): void {
    if (!ensureWorkspaceWritable()) return;
    if (!Number.isFinite(val) || val <= 0 || val > 24) return;
    hoursPerDay.value = Number(val);
    for (const p of projects.value) {
      if (worklogs.value.some((wl) => wl.projectId === p.id)) {
        syncProjectUsedDays(p.id);
      }
    }
    persist();
    pushToast(`已更新每日标准工时为 ${hoursPerDay.value} 小时/人天`, 'info');
  }

  // --------------------------------------------------------------------------
  // Computed Lookups & Accurate Aggregation (NO incremental rounding errors!)
  // --------------------------------------------------------------------------
  const activeTab = computed<WorkspaceTab>(() => tabs.value.find((t) => t.id === activeTabId.value) ?? tabs.value[0]);
  const scopedProject = computed<Project | null>(() => (activeTab.value.projectId ? getProject(activeTab.value.projectId) : null));
  const activeProjects = computed<Project[]>(() => projects.value.filter((p) => !p.archived));
  const archivedProjects = computed<Project[]>(() => projects.value.filter((p) => p.archived));
  const activePeople = computed<Person[]>(() => selectPeople(people.value, { includeExternal: true }));
  const internalActivePeople = computed<Person[]>(() => selectPeople(people.value));
  const archivedPeople = computed<Person[]>(() => selectPeople(people.value, { status: 'archived', includeExternal: true, includeTemporary: true }));
  const workspaceRollup = computed<HierarchyRollupResult>(() =>
    computeHierarchyRollup({
      worklogs: worklogs.value,
      workItems: workItems.value,
      contracts: contracts.value,
    })
  );
  function computeScopedRollup(scopedLogs: Worklog[]): HierarchyRollupResult {
    return computeHierarchyRollup({
      worklogs: scopedLogs,
      workItems: workItems.value,
      contracts: contracts.value,
    });
  }
  const pinnedProjects = computed<Project[]>(() => projects.value.filter((p) => p.pinned && !p.archived));
  const recommendedProjects = computed<Project[]>(() =>
    recommendProjects(projects.value, projectUsage.value, currentDate.value)
  );
  const allProjectRoles = computed<string[]>(() => {
    const set = new Set<string>(
      workspaceConfig.value.rolePresets.length > 0 ? workspaceConfig.value.rolePresets : DEFAULT_PROJECT_ROLES
    );
    for (const p of projects.value) {
      if (p.myRole && p.myRole.trim()) set.add(p.myRole.trim());
    }
    return [...set];
  });
  const openRiskCount = computed<number>(() =>
    risks.value.filter((r) => r.status !== '已关闭' && r.status !== '已缓解').length
  );
  const activeMilestoneCount = computed<number>(() =>
    milestones.value.filter((m) => m.status !== '已完成').length
  );
  const unreadNotificationCount = computed<number>(() => notifications.value.filter((n) => !n.read).length);

  function isMeetingCandidateUnresolved(cand: MeetingCandidate): boolean {
    const linked = workItems.value.find((w) => w.id === cand.targetItemId);
    return isMeetingCandidateUnresolvedShared(cand, linked, currentDate.value);
  }

  const meetingLeftoverCount = computed<number>(() =>
    meetings.value.reduce((sum, m) => sum + m.candidates.filter(isMeetingCandidateUnresolved).length, 0)
  );

  const brokenFileCount = computed<number>(() => files.value.filter((f) => f.status === 'missing').length);

  function getProject(id: string | null | undefined): Project | null {
    if (!id) return null;
    return projects.value.find((p) => p.id === id) ?? null;
  }

  function getPerson(id: string): Person {
    return (
      people.value.find((p) => p.id === id) ?? {
        id,
        name: '未指定',
        short: '?',
        title: '',
        dept: '',
        capacityHours: 0,
        tags: [],
      }
    );
  }

  function getStatusMeta(key: WorkItemStatus): StatusMeta {
    return PM_STATUSES.find((s) => s.key === key) ?? { key, tone: 'slate', desc: '' };
  }

  function getScopedItems(projectId: string | null): WorkItem[] {
    if (!projectId) return workItems.value;
    return workItems.value.filter((w) => w.projectId === projectId || w.relatedProjectIds.includes(projectId));
  }

  function getAttentionItems(projectId: string | null): WorkItem[] {
    const today = currentDate.value;
    const archivedIds = new Set(archivedProjects.value.map((p) => p.id));
    return getScopedItems(projectId).filter((w) => {
      if (w.recurrence) return false;
      if (w.status === '已完成' || w.status === '已终止') return false;
      if (
        !projectId &&
        w.projectId &&
        archivedIds.has(w.projectId) &&
        !w.relatedProjectIds.some((rid) => !archivedIds.has(rid))
      ) {
        return false;
      }
      const stale = getItemStaleDays(w, today) ?? 0;
      const dueFollow = Boolean(w.nextFollowUpAt && w.nextFollowUpAt <= today);
      const dueReview = Boolean(w.reviewAt && w.reviewAt <= today);
      return w.status === '已阻塞' || w.status === '待反馈' || stale >= 14 || dueFollow || dueReview;
    });
  }

  function getCurrentWeekWorklogs(projectId: string | null = null, refDate: string = todayStr()): Worklog[] {
    const inWeek = filterItemsInCurrentWeek(worklogs.value, refDate);
    if (!projectId) return inWeek;
    return inWeek.filter((wl) => wl.projectId === projectId);
  }

  function getProjectLoggedHours(projectId: string): number {
    return sumActualProjectHours(worklogs.value, projectId);
  }

  // Always compute man-days from summed raw hours / hoursPerDay — eliminates incremental rounding drift!
  function hoursToManDays(hours: number): number {
    return hoursToPersonDays(hours, hoursPerDay.value);
  }

  function getProjectUsedDays(projectId: string): number {
    const logged = getProjectLoggedHours(projectId);
    if (logged > 0) return hoursToManDays(logged);
    if (worklogs.value.some((wl) => wl.projectId === projectId)) return 0;
    return getProject(projectId)?.usedDays ?? 0;
  }

  // --------------------------------------------------------------------------
  // Notification History + Toasts
  // --------------------------------------------------------------------------
  function prepareToast(message: string, level: NotificationLevel = 'info'): AppNotification {
    const now = new Date();
    const ts = `${todayStr()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const notification: AppNotification = {
      id,
      message,
      level,
      timestamp: ts,
      read: notifOpen.value,
    };
    return notification;
  }

  function showPreparedToast(notification: AppNotification): void {
    if (!notifications.value.some((entry) => entry.id === notification.id)) {
      notifications.value.unshift(notification);
      if (notifications.value.length > 150) notifications.value = notifications.value.slice(0, 150);
    }
    toasts.value.push({ id: notification.id, message: notification.message, level: notification.level });
    setTimeout(() => {
      toasts.value = toasts.value.filter((t) => t.id !== notification.id);
    }, notification.level === 'error' ? 5000 : 3000);
  }

  function pushToast(message: string, level: NotificationLevel = 'info'): AppNotification {
    const notification = prepareToast(message, level);
    showPreparedToast(notification);
    return notification;
  }

  function markAllNotificationsRead(): void {
    if (!ensureWorkspaceWritable()) return;
    notifications.value.forEach((n) => {
      n.read = true;
    });
    persist();
  }

  function clearNotifications(): void {
    if (!ensureWorkspaceWritable()) return;
    notifications.value = [];
    persist();
  }

  function refreshTabLabel(tab: WorkspaceTab): void {
    const p = getProject(tab.projectId);
    tab.label = p ? `${p.name} · ${routeLabel(tab.route)}` : routeLabel(tab.route);
    tab.color = p ? p.color : '#3B5BDB';
  }

  function recordProjectSwitch(nextProjectId: string | null | undefined, previousProjectId: string | null | undefined): void {
    if (!nextProjectId || nextProjectId === previousProjectId) return;
    const project = getProject(nextProjectId);
    if (!project || project.archived) return;
    syncProjectUsageNamespace();
    projectUsage.value = recordProjectUsage(projectUsage.value, nextProjectId, todayStr(), new Date().toISOString());
    saveFormDraft(projectUsageDraftKey(), projectUsage.value);
  }

  function nextWorkspaceTabId(): string {
    const base = `T-${Date.now().toString(36)}`;
    let id = base;
    let suffix = 1;
    while (tabs.value.some((tab) => tab.id === id)) id = `${base}-${suffix++}`;
    return id;
  }

  function navigate(route: RouteKey, projectIdOverride?: string | null): void {
    if (!ensureWorkspaceWritable()) return;
    const tab = activeTab.value;
    const previousProjectId = tab.projectId;
    if (tab.route !== route || (projectIdOverride !== undefined && tab.projectId !== projectIdOverride)) {
      inspector.value = null;
    }
    tab.route = route;
    if (projectIdOverride !== undefined) tab.projectId = projectIdOverride;
    recordProjectSwitch(tab.projectId, previousProjectId);
    refreshTabLabel(tab);
    if (tab.projectId) {
      const p = getProject(tab.projectId);
      if (p?.rootPath && window.desktop?.watchProjectDir) {
        void window.desktop.watchProjectDir(p.id, p.rootPath);
      }
    }
    persist();
  }

  function openInNewTab(route: RouteKey, projectId: string | null = null): void {
    if (!ensureWorkspaceWritable()) return;
    const previousProjectId = activeTab.value.projectId;
    inspector.value = null;
    const existing = tabs.value.find((t) => t.route === route && t.projectId === projectId);
    if (existing) {
      activeTabId.value = existing.id;
      recordProjectSwitch(existing.projectId, previousProjectId);
      persist();
      return;
    }
    const tab: WorkspaceTab = {
      id: nextWorkspaceTabId(),
      route,
      projectId,
      label: '',
      color: '#3B5BDB',
    };
    refreshTabLabel(tab);
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    recordProjectSwitch(tab.projectId, previousProjectId);
    if (projectId) {
      const p = getProject(projectId);
      if (p?.rootPath && window.desktop?.watchProjectDir) {
        void window.desktop.watchProjectDir(p.id, p.rootPath);
      }
    }
    persist();
  }

  function selectTab(tabId: string): void {
    if (!ensureWorkspaceWritable()) return;
    if (!tabs.value.some((t) => t.id === tabId)) return;
    if (activeTabId.value === tabId) return;
    const previousProjectId = activeTab.value.projectId;
    inspector.value = null;
    activeTabId.value = tabId;
    recordProjectSwitch(activeTab.value.projectId, previousProjectId);
    persist();
  }

  function closeTab(tabId: string): void {
    if (!ensureWorkspaceWritable()) return;
    if (tabs.value.length <= 1) return;
    const idx = tabs.value.findIndex((t) => t.id === tabId);
    if (idx < 0) return;
    const closingActive = activeTabId.value === tabId;
    const previousProjectId = activeTab.value.projectId;
    tabs.value.splice(idx, 1);
    if (closingActive) {
      inspector.value = null;
      activeTabId.value = tabs.value[Math.max(0, idx - 1)].id;
      recordProjectSwitch(activeTab.value.projectId, previousProjectId);
    }
    persist();
  }

  function openInspector(type: InspectorState['type'], id: string, tab: InspectorState['tab'] = 'overview'): void {
    inspector.value = { type, id, tab };
  }

  function closeInspector(): void {
    inspector.value = null;
  }

  function toggleTheme(): void {
    if (!ensureWorkspaceWritable()) return;
    theme.value = theme.value === 'light' ? 'dark' : 'light';
    persist();
  }

  // --------------------------------------------------------------------------
  // Projects CRUD + Archiving + Shared Members Management
  // --------------------------------------------------------------------------
  async function validateProjectDirectory(projectId: string, root: string): Promise<boolean> {
    if (!root.trim()) return true;
    const ignoreCase = window.desktop?.platform === 'win32' || window.desktop?.platform === 'darwin';
    let base = '';
    try { base = (await window.desktop?.getSettings?.())?.projectBaseDir || ''; } catch { /* a missing preference does not alter project ownership */ }
    if (base && projectDirectoryKey(root, ignoreCase) === projectDirectoryKey(base, ignoreCase)) {
      pushToast('请选择上级目录中的独立项目文件夹，不能直接使用项目上级目录', 'warn');
      return false;
    }
    const conflict = findProjectDirectoryConflict(root, projects.value, projectId, ignoreCase);
    if (conflict) {
      pushToast(`目录与项目「${conflict.name}」的目录重叠，请为每个项目选择独立文件夹`, 'warn');
      return false;
    }
    return true;
  }

  async function createProject(input: {
    name: string;
    code?: string;
    client?: string;
    myRole?: ProjectRole;
    phase?: string;
    budgetDays?: number | null;
    rootPath?: string;
    color?: string;
    initFolders?: boolean;
    skipInitialScan?: boolean;
  }): Promise<Project> {
    if (!ensureWorkspaceWritable()) return null as unknown as Project;
    const originUid = activeWorkspaceUid;
    const originSampleMode = isSampleMode.value;
    if (!(await validateProjectDirectory('', input.rootPath || ''))) return null as unknown as Project;
    if (!ensureWorkspaceWritable() || activeWorkspaceUid !== originUid || isSampleMode.value !== originSampleMode) return null as unknown as Project;
    const palette = ['#3B5BDB', '#7C3AED', '#0D9488', '#D97706', '#2563EB', '#DC2626', '#059669'];
    const id = allocateId('P', projects.value.map((p) => p.id));
    const today = todayStr();
    const rawBudget = input.budgetDays;
    const parsedBudget =
      rawBudget === null || rawBudget === undefined || rawBudget === ('' as unknown as number)
        ? null
        : Number.isFinite(Number(rawBudget)) && Number(rawBudget) > 0
          ? Number(rawBudget)
          : null;
    const project: Project = {
      id,
      code: input.code?.trim() || `PRJ-${id.slice(2)}`,
      name: input.name.trim(),
      client: input.client?.trim() || '内部项目',
      myRole: input.myRole || '项目经理',
      phase: input.phase?.trim() || '启动筹备',
      progress: 0,
      health: '正常',
      pinned: activeProjects.value.filter((p) => p.pinned).length < 4,
      color: input.color || palette[projects.value.length % palette.length],
      rootPath: input.rootPath?.trim() || '',
      budgetDays: parsedBudget,
      usedDays: 0,
      nextMilestone: '待设定阶段里程碑',
      members: [{ personId: 'U-ME', role: input.myRole || '项目经理', since: today }],
      archived: false,
    };
    projects.value.unshift(project);

    return trackPhysicalFileOp(
      (async (): Promise<Project> => {
        let scannedOk = false;
        let initFailedMsg = '';
        let truncationNote = '';
        if (project.rootPath && window.desktop && !input.skipInitialScan) {
          if (input.initFolders) {
            try {
              await window.desktop.initProjectFolders(project.rootPath, [...workspaceConfig.value.folderTemplates]);
            } catch (err) {
              initFailedMsg = err instanceof Error ? err.message : '本地目录初始化失败';
            }
          }
          if (!initFailedMsg) {
            try {
              if (window.desktop.scanDirectoryWithStats) {
                const scanRes = await window.desktop.scanDirectoryWithStats(project.rootPath);
                if (isSampleMode.value !== originSampleMode || activeWorkspaceUid !== originUid) return project;
                mergeScannedDiskFiles(project.id, scanRes.files, { allowDuringTransition: true });
                if (scanRes.truncated) {
                  truncationNote = scanRes.reasons.join('；');
                  projectScanWarnings.value[project.id] = {
                    truncated: true,
                    reasons: scanRes.reasons,
                    scannedAt: todayStr(),
                  };
                } else {
                  delete projectScanWarnings.value[project.id];
                }
              } else {
                const scanned = await window.desktop.scanDirectory(project.rootPath);
                if (isSampleMode.value !== originSampleMode || activeWorkspaceUid !== originUid) return project;
                mergeScannedDiskFiles(project.id, scanned, { allowDuringTransition: true });
              }
              void window.desktop.watchProjectDir?.(project.id, project.rootPath);
              scannedOk = true;
            } catch (err) {
              initFailedMsg = err instanceof Error ? err.message : '本地目录扫描失败';
              if (isSampleMode.value === originSampleMode && activeWorkspaceUid === originUid) {
                projectScanWarnings.value[project.id] = {
                  scanError: initFailedMsg,
                  reasons: [initFailedMsg],
                  scannedAt: todayStr(),
                };
              }
            }
          }
        }

        if (isSampleMode.value !== originSampleMode || activeWorkspaceUid !== originUid) return project;
        let expectedProjectId = project.id;
        const notification = initFailedMsg
          ? prepareToast(`项目「${project.name}」已创建，但本地目录处理失败：${initFailedMsg}`, 'warn')
          : truncationNote
            ? prepareToast(`已创建项目「${project.name}」，但目录扫描不完整：${truncationNote}`, 'warn')
            : prepareToast(`已创建项目「${project.name}」${scannedOk ? '并完成本地目录扫描' : ''}`, 'success');
        const confirmation = queueRecordConfirmation(`projects:${project.id}`, notification, (snapshot) => {
          const saved = snapshot.projects?.find((entry) => entry.id === expectedProjectId);
          const committed = Boolean(saved && saved.name === project.name && saved.code === project.code);
          // Only update a retained creation handle after rebase has finished;
          // changing the live object during rebase would corrupt its snapshot.
          if (committed) project.id = expectedProjectId;
          return committed;
        });
        confirmation.rebase = (sent, _rebasedSent, live, _rebasedLive, sentRemaps, liveRemaps) => {
          const wasSent = sent.projects?.some((entry) => entry.id === expectedProjectId);
          const isLive = live.projects?.some((entry) => entry.id === expectedProjectId);
          if (!wasSent && !isLive) return;
          expectedProjectId = (wasSent ? sentRemaps : liveRemaps).projects?.[expectedProjectId] ?? expectedProjectId;
          confirmation.key = `projects:${expectedProjectId}`;
        };
        persist({ allowDuringTransition: true });
        if (!workspaceTransitionLabel.value) {
          openInNewTab('files', project.id);
        }
        if (!(await flushPendingPersistence())) return project;
        return getProject(expectedProjectId) ?? project;
      })()
    );
  }

  function archiveProject(projectId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const proj = getProject(projectId);
    if (!proj) return;
    proj.archived = true;
    proj.archivedAt = todayStr();
    proj.pinned = false;
    persist();
    pushToast(`已归档项目「${proj.name}」（历史事项与工时完整保留，可随时恢复）`, 'info');
  }

  function restoreProject(projectId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const proj = getProject(projectId);
    if (!proj) return;
    proj.archived = false;
    proj.archivedAt = undefined;
    persist();
    pushToast(`已恢复项目「${proj.name}」到活跃列表`, 'success');
  }

  function updateProject(
    projectId: string,
    patch: Partial<
      Pick<Project, 'name' | 'code' | 'client' | 'myRole' | 'phase' | 'health' | 'progress' | 'budgetDays' | 'color'>
    >
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const proj = getProject(projectId);
    if (!proj) return;
    if (patch.name !== undefined && patch.name.trim()) proj.name = patch.name.trim();
    if (patch.code !== undefined && patch.code.trim()) proj.code = patch.code.trim();
    if (patch.client !== undefined) proj.client = patch.client.trim() || '内部项目';
    if (patch.myRole !== undefined && patch.myRole.trim()) {
      proj.myRole = patch.myRole.trim();
      const me = proj.members.find((m) => m.personId === 'U-ME');
      if (me) me.role = proj.myRole;
    }
    if (patch.phase !== undefined && patch.phase.trim()) proj.phase = patch.phase.trim();
    if (patch.health !== undefined) proj.health = patch.health;
    if (patch.progress !== undefined) {
      const pNum = Number(patch.progress);
      if (Number.isFinite(pNum)) proj.progress = Math.max(0, Math.min(100, Math.round(pNum)));
    }
    if (patch.budgetDays !== undefined) {
      const raw = patch.budgetDays;
      proj.budgetDays =
        raw === null || !Number.isFinite(Number(raw)) || Number(raw) <= 0 ? null : Number(raw);
    }
    if (patch.color !== undefined && patch.color.trim()) proj.color = patch.color.trim();

    // Sync open workspace tabs so project name/color updates reflect immediately everywhere
    for (const tab of tabs.value) {
      if (tab.projectId === projectId) refreshTabLabel(tab);
    }
    persist();
    pushToast(`已更新项目「${proj.name}」基础信息`, 'success');
  }

  function deleteProject(projectId: string): void {
    if (!ensureWorkspaceWritable()) return;
    // Prefer archiving by default; hard delete remains available for cleanup if explicitly requested
    archiveProject(projectId);
  }

  function addProjectMember(projectId: string, personId: string, role: string): void {
    if (!ensureWorkspaceWritable()) return;
    const proj = getProject(projectId);
    if (!proj) return;
    const existing = proj.members.find((m) => m.personId === personId);
    if (existing) {
      existing.role = role.trim() || existing.role;
    } else {
      proj.members.push({ personId, role: role.trim() || '项目成员', since: todayStr() });
    }
    persist();
    pushToast(`已更新「${proj.name}」项目成员：${getPerson(personId).name}`, 'success');
  }

  function removeProjectMember(projectId: string, personId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const proj = getProject(projectId);
    if (!proj || personId === 'U-ME') return;
    proj.members = proj.members.filter((m) => m.personId !== personId);
    persist();
    pushToast(`已将 ${getPerson(personId).name} 移出「${proj.name}」`, 'info');
  }

  function createPerson(input: PersonInput): Person {
    if (!ensureWorkspaceWritable()) return null as unknown as Person;
    const name = input.name.trim();
    const id = allocateId('U', people.value.map((person) => person.id), 2);
    const person = createPersonRecord({ ...input, name }, id);
    people.value.push(person);
    persist();
    pushToast(input.temporary ? `已记录临时人员「${person.name}」` : `已添加成员「${person.name}」到共享人员池`, 'success');
    return person;
  }

  function updatePerson(personId: string, patch: PersonPatch): void {
    if (!ensureWorkspaceWritable()) return;
    const person = people.value.find((entry) => entry.id === personId);
    if (!person) return;
    updatePersonRecord(person, patch);
    persist();
    pushToast(`已更新成员「${person.name}」档案`, 'success');
  }

  function archivePerson(personId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const person = people.value.find((entry) => entry.id === personId);
    if (!person || !setPersonArchived(person, true, todayStr())) return;
    persist();
    pushToast(`已停用/归档成员「${person.name}」（全部历史工时与事项姓名完整保留，可随时恢复）`, 'info');
  }

  function restorePerson(personId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const person = people.value.find((entry) => entry.id === personId);
    if (!person) return;
    setPersonArchived(person, false, '');
    persist();
    pushToast(`已恢复成员「${person.name}」为活跃状态`, 'success');
  }

  function deletePerson(personId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const decision = personRemoval(personId, {
      worklogs: worklogs.value, workItems: workItems.value, projects: projects.value, meetings: meetings.value,
      milestones: milestones.value, risks: risks.value, contracts: contracts.value,
      signals: signals.value,
    });
    if (decision === 'protected') return;
    if (decision === 'archive') {
      archivePerson(personId);
      return;
    }
    people.value = people.value.filter((person) => person.id !== personId);
    inspectorPeopleEpoch.value += 1;
    if (inspector.value?.type === 'person' && inspector.value.id === personId) inspector.value = null;
    persist();
    pushToast('该成员无任何历史关联记录，已从人员池移除', 'info');
  }

  // --------------------------------------------------------------------------
  // WorkItem Multi-Person Participation & Assignments + Cross-Project Check
  // --------------------------------------------------------------------------
  function toggleWorkItemParticipant(itemId: string, personId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return;
    if (!Array.isArray(item.participantIds)) item.participantIds = [];
    const idx = item.participantIds.indexOf(personId);
    if (idx >= 0) item.participantIds.splice(idx, 1);
    else item.participantIds.push(personId);
    markNonWorklogMove(item, todayStr());
    persist();
  }

  function addWorkItemAssignment(itemId: string, personId: string, task: string, dueDate = ''): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item || !task.trim()) return;
    if (!Array.isArray(item.assignments)) item.assignments = [];
    if (!Array.isArray(item.participantIds)) item.participantIds = [];
    if (personId && personId !== item.ownerId && !item.participantIds.includes(personId)) {
      item.participantIds.push(personId);
    }
    item.assignments.push({
      id: createChildId('ASG'),
      personId: personId || item.ownerId,
      task: task.trim(),
      status: '未开始',
      ...(dueDate.trim() ? { dueDate: dueDate.trim() } : {}),
      updatedAt: todayStr(),
    });
    markNonWorklogMove(item, todayStr());
    persist();
    pushToast(`已为 ${getPerson(personId).name} 添加分工`, 'success');
  }

  function updateWorkItemAssignmentStatus(itemId: string, assignmentId: string, status: AssignmentStatus): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    const asg = item?.assignments?.find((a) => a.id === assignmentId);
    if (!item || !asg) return;
    asg.status = status;
    asg.updatedAt = todayStr();
    markNonWorklogMove(item, todayStr());
    persist();
  }

  function updateWorkItemAssignmentDueDate(itemId: string, assignmentId: string, dueDate: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    const asg = item?.assignments?.find((a) => a.id === assignmentId);
    if (!item || !asg) return;
    asg.dueDate = dueDate.trim() || undefined;
    asg.updatedAt = todayStr();
    persist();
  }

  function removeWorkItemAssignment(itemId: string, assignmentId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item || !Array.isArray(item.assignments)) return;
    item.assignments = item.assignments.filter((a) => a.id !== assignmentId);
    persist();
  }

  function updateWorkItemDevStage(itemId: string, devStage: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return;
    item.devStage = devStage.trim() || undefined;
    persist();
  }

  function toggleWorkItemRelatedProject(itemId: string, relatedProjectId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item || relatedProjectId === item.projectId) return;
    const targetProj = getProject(relatedProjectId);
    if (!targetProj) return;
    // Enforce rule: check current user participates in target project
    const iParticipate = targetProj.members.some((m) => m.personId === 'U-ME');
    if (!iParticipate) {
      pushToast(`你尚未加入「${targetProj.name}」，请先在项目中添加本人参与关系`, 'warn');
      return;
    }
    const idx = item.relatedProjectIds.indexOf(relatedProjectId);
    if (idx >= 0) item.relatedProjectIds.splice(idx, 1);
    else item.relatedProjectIds.push(relatedProjectId);
    persist();
  }

  // --------------------------------------------------------------------------
  // Mention Sync Helper + Meetings
  // --------------------------------------------------------------------------
  // Mentions make people participants in an existing item. They never create
  // individual tasks.
  function addMentionParticipants(item: WorkItem | undefined, ids: string[]): void {
    if (!item || !ids.length) return;
    item.participantIds = [...new Set([...(item.participantIds ?? []), ...ids.filter(Boolean)])];
  }

  // Draft tokens become lightweight people only as part of saving their owning
  // source. A dismissed form therefore never creates a shared or orphan record.
  function registerTemporaryMentions(text: string): void {
    for (const { id, name } of temporaryMentionsInText(text)) {
      if (people.value.some((person) => person.id === id)) continue;
      people.value.push({ id, name, short: name.slice(0, 1), title: '', dept: '', capacityHours: 0, external: true, temporary: true, tags: [] });
    }
  }

  function syncMentionsForSource(params: {
    text: string;
    projectId: string;
    sourceKind: MentionSourceKind;
    sourceRefId: string;
    dueDate?: string;
    targetItemId?: string;
    activityId?: string;
    meetingId?: string;
  }): string[] {
    registerTemporaryMentions(params.text);
    const personIds = extractMentionedPersonIds(params.text, people.value);
    addMentionParticipants(workItems.value.find((item) => item.id === params.targetItemId), personIds);
    return personIds;
  }

  function stripMentionsForMatching(raw: string): string {
    return raw.replace(/@([^\s@，。；、,.;:：!！?？()（）[\]【】"'<>]+)(?:\(([^()\s]+)\))?/g,
      (_match, _name: string, id: string | undefined) =>
        id && !/^U-[\w.-]+$/.test(id) && !people.value.some((person) => person.id === id) ? ` (${id})` : ' ');
  }

  function extractStrictActionCore(raw: string): string {
    const withoutMentions = stripMentionsForMatching(raw)
      .replace(/<[^>]+>/g, ' ')
      .replace(/^(?:\s*(?:\d+[、.)）]|[-*•]))+\s*/, '')
      .replace(/[\s，。；、,.;:：!！?？()（）[\]【】"'<>—\-_]+/g, '')
      .toLowerCase();
    const stripped = withoutMentions.replace(
      /^(?:并|并且|同时|另外|以及)*(?:请让|请|麻烦|辛苦|让|由|待|需要)+/,
      ''
    );
    return stripped || withoutMentions;
  }

  // Only associate a meeting passage when it identifies one candidate action.
  // A meeting can contain several unrelated actions, so do not broadcast all mentions.
  function meetingMentionIds(mtg: Meeting, cand: MeetingCandidate): string[] {
    const ids = new Set(extractMentionedPersonIds(cand.text, people.value));
    const core = (text: string): string => extractStrictActionCore(text);
    const candidateCore = core(cand.text);
    if (!candidateCore) return [...ids];
    const passages = [
      mtg.summary ?? '',
      ...(mtg.notesHtml ?? []),
      ...(mtg.chapters ?? []).flatMap((ch) => [ch.title, ch.summary]),
      mtg.transcriptSnippet,
    ]
      .filter(Boolean)
      .flatMap((text) => String(text).replace(/<\/?(?:p|div|li|br|h[1-6])[^>]*>/gi, '\n')
        .replace(/<[^>]*>/g, ' ').split(/[，,；;。！？!?\n]+/));
    for (const passage of passages) {
      const passageCore = core(passage);
      if (!passageCore) continue;
      const matches = (mtg.candidates ?? []).filter((candidate) => {
        const c = core(candidate.text);
        return Boolean(c && c === passageCore);
      });
      if (matches.length === 1 && matches[0].id === cand.id) {
        for (const id of extractMentionedPersonIds(passage, people.value)) ids.add(id);
      }
    }
    return [...ids];
  }

  function syncMeetingMentionsInternal(mtg: Meeting): void {
    for (const cand of mtg.candidates ?? []) {
      if (!cand.confirmed || !cand.targetItemId) continue;
      const item = workItems.value.find((entry) => entry.id === cand.targetItemId);
      addMentionParticipants(item, meetingMentionIds(mtg, cand));
    }
  }

  function syncMeetingMentions(meetingId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const mtg = meetings.value.find((m) => m.id === meetingId);
    if (!mtg) return;
    syncMeetingMentionsInternal(mtg);
    persist();
  }

  function createMeeting(input: {
    projectId: string;
    title: string;
    date?: string;
    location?: string;
    summary?: string;
    notes?: string;
    attendees?: string[];
    recurrence?: Meeting['recurrence'];
  }): Meeting {
    if (!ensureWorkspaceWritable()) return null as unknown as Meeting;
    const meetingDate = input.date?.trim() || todayStr();
    const datePart = meetingDate.slice(0, 10);
    if (!input.title.trim() || !isValidCalendarDate(datePart) ||
        (input.recurrence && (!['daily', 'weekly', 'monthly'].includes(input.recurrence.frequency) ||
          (input.recurrence.until && (!isValidCalendarDate(input.recurrence.until) || input.recurrence.until < datePart))))) {
      pushToast('请填写会议主题、有效日期和有效的重复结束日期', 'warn');
      return null as unknown as Meeting;
    }
    const id = allocateId('MTG', meetings.value.map((m) => m.id));
    const now = new Date();
    const nowLabel = `${todayStr()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const dateLabel = input.date?.trim() || nowLabel;
    const notesLines = (input.notes || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    const mtg: Meeting = {
      id,
      projectId: input.projectId || '',
      relatedProjectIds: [],
      title: input.title.trim(),
      ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
      date: dateLabel,
      ...(input.recurrence ? { recurrence: input.recurrence } : {}),
      createdAt: nowLabel,
      location: input.location?.trim() || '线下/线上会议',
      attendees: input.attendees && input.attendees.length ? input.attendees : ['U-ME'],
      mediaFiles: [],
      transcriptSnippet: '',
      notesHtml: notesLines,
      candidates: [],
    };
    meetings.value.unshift(mtg);
    selectedMeetingId.value = id;
    registerTemporaryMentions([mtg.title, mtg.summary ?? '', ...mtg.notesHtml].join('\n'));
    syncMeetingMentionsInternal(mtg);
    persist();
    pushToast(`已创建会议「${mtg.title}」`, 'success');
    return mtg;
  }

  function updateMeeting(
    meetingId: string,
    patch: Partial<Pick<Meeting, 'title' | 'date' | 'location' | 'summary' | 'projectId' | 'transcriptSnippet' | 'notesHtml' | 'chapters' | 'attendees'>> & { recurrence?: Meeting['recurrence'] | null },
    options?: { silent?: boolean }
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const mtg = meetings.value.find((m) => m.id === meetingId);
    if (!mtg) return;
    const nextDate = patch.date?.trim() || mtg.date;
    const nextRecurrence = patch.recurrence === undefined ? mtg.recurrence : patch.recurrence;
    if (!isValidCalendarDate(nextDate.slice(0, 10)) ||
        (nextRecurrence && (!['daily', 'weekly', 'monthly'].includes(nextRecurrence.frequency) ||
          (nextRecurrence.until && (!isValidCalendarDate(nextRecurrence.until) || nextRecurrence.until < nextDate.slice(0, 10)))))) {
      pushToast('会议日期或重复结束日期无效', 'warn');
      return;
    }
    if (patch.date !== undefined && mtg.seriesId && mtg.occurrenceDate) {
      const series = meetings.value.find((meeting) => meeting.id === mtg.seriesId);
      if (series?.recurrence) {
        series.recurrence = { ...series.recurrence, exceptions: {
          ...series.recurrence.exceptions, [mtg.occurrenceDate]: nextDate.slice(0, 10),
        } };
      }
    }
    if (patch.date !== undefined && !mtg.recurrence && mtg.date.slice(0, 10) !== nextDate.slice(0, 10)) {
      for (const worklog of worklogs.value) {
        if (worklog.meetingId === mtg.id || (mtg.seriesId && worklog.meetingId === mtg.seriesId && worklog.meetingOccurrenceDate === mtg.occurrenceDate)) {
          worklog.meetingActualDate = nextDate.slice(0, 10);
        }
      }
    }
    if (patch.title !== undefined && patch.title.trim()) mtg.title = patch.title.trim();
    if (patch.date !== undefined && patch.date.trim()) mtg.date = patch.date.trim();
    if (patch.location !== undefined) mtg.location = patch.location.trim();
    if (patch.summary !== undefined) mtg.summary = patch.summary.trim();
    if (patch.projectId !== undefined) mtg.projectId = patch.projectId;
    if (patch.transcriptSnippet !== undefined) mtg.transcriptSnippet = patch.transcriptSnippet;
    if (patch.notesHtml !== undefined) mtg.notesHtml = patch.notesHtml;
    if (patch.chapters !== undefined) mtg.chapters = patch.chapters;
    if (patch.attendees !== undefined && patch.attendees.length > 0) mtg.attendees = patch.attendees;
    if (patch.recurrence === null) delete mtg.recurrence;
    else if (patch.recurrence !== undefined) mtg.recurrence = patch.recurrence;
    registerTemporaryMentions([
      mtg.title,
      mtg.summary ?? '',
      ...mtg.notesHtml,
      ...(mtg.chapters ?? []).flatMap((ch) => [ch.title, ch.summary]),
      mtg.transcriptSnippet,
    ].join('\n'));
    if (
      patch.title !== undefined ||
      patch.summary !== undefined ||
      patch.notesHtml !== undefined ||
      patch.chapters !== undefined ||
      patch.transcriptSnippet !== undefined ||
      patch.projectId !== undefined
    ) {
      syncMeetingMentionsInternal(mtg);
    }
    persist();
    if (!options?.silent) {
      pushToast(`已更新会议「${mtg.title}」信息`, 'success');
    }
  }

  function addTemporaryMeetingAttendee(meetingId: string, rawName: string): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const meeting = meetings.value.find((entry) => entry.id === meetingId);
    if (!meeting) return false;
    try {
      const person = createTemporaryMentionPerson(rawName);
      people.value.push(person);
      meeting.attendees.push(person.id);
      persist();
      return true;
    } catch {
      pushToast('请输入 80 字以内的临时参会人姓名', 'warn');
      return false;
    }
  }

  function materializeMeetingOccurrence(seriesId: string, occurrenceDate: string, displayedDate: string): Meeting | null {
    if (!ensureWorkspaceWritable()) return null;
    const series = meetings.value.find((meeting) => meeting.id === seriesId);
    if (!series?.recurrence) return null;
    let occurrence = meetings.value.find((meeting) => meeting.seriesId === seriesId && meeting.occurrenceDate === occurrenceDate);
    if (occurrence && occurrence.date.slice(0, 10) !== displayedDate) {
      pushToast('该会议场次已被修改，请刷新后重新选择', 'warn');
      return null;
    }
    if (!occurrence && !meetingCalendarOccurrences(series, displayedDate, displayedDate).some((entry) => entry.key === occurrenceDate)) return null;
    if (!occurrence) {
      occurrence = {
        // A stable identity lets independent windows refer to the same occurrence.
        id: `${seriesId}@${occurrenceDate}`,
        projectId: series.projectId,
        relatedProjectIds: [...series.relatedProjectIds],
        title: series.title,
        ...(series.summary ? { summary: series.summary } : {}),
        date: `${displayedDate}${series.date.slice(10)}`,
        createdAt: todayStr(),
        location: series.location,
        attendees: [...series.attendees],
        mediaFiles: [], transcriptSnippet: '', notesHtml: [], candidates: [],
        seriesId, occurrenceDate,
      };
      meetings.value.unshift(occurrence);
      persist();
    }
    return meetings.value.find((meeting) => meeting.id === occurrence!.id) ?? null;
  }

  function openMeetingOccurrence(seriesId: string, occurrenceDate: string, displayedDate: string): void {
    const series = meetings.value.find((meeting) => meeting.id === seriesId);
    if (!series) return;
    if (!series.recurrence) { openMeeting(series.id); return; }
    const existing = meetings.value.find((meeting) => meeting.seriesId === seriesId && meeting.occurrenceDate === occurrenceDate);
    if (existing && !existing.cancelledOccurrence) { openMeeting(existing.id); return; }
    if (!existing && !meetingCalendarOccurrences(series, displayedDate, displayedDate).some((entry) => entry.key === occurrenceDate)) return;
    meetingOccurrencePreview.value = { seriesId, occurrenceDate, displayedDate, workspaceUid: activeWorkspaceUid };
  }

  function actOnMeetingOccurrence(action: 'record' | 'move' | 'cancel' | 'restore', nextDate?: string): boolean {
    const preview = meetingOccurrencePreview.value;
    if (!preview || preview.workspaceUid !== activeWorkspaceUid || !ensureWorkspaceWritable()) return false;
    if (action === 'move' && (!nextDate || !isValidCalendarDate(nextDate.slice(0, 10)))) return false;
    const series = meetings.value.find((entry) => entry.id === preview.seriesId);
    const prior = meetings.value.find((entry) => entry.seriesId === preview.seriesId && entry.occurrenceDate === preview.occurrenceDate);
    const cancelled = Boolean(prior?.cancelledOccurrence || series?.recurrence?.exceptions?.[preview.occurrenceDate] === null);
    if ((cancelled && action !== 'restore') || (!cancelled && action === 'restore')) return false;
    const occurrence = materializeMeetingOccurrence(preview.seriesId, preview.occurrenceDate, preview.displayedDate);
    if (!occurrence) return false;
    if (action === 'cancel') deleteMeeting(occurrence.id);
    else if (action === 'move' && nextDate) updateMeeting(occurrence.id, { date: nextDate });
    else if (action === 'restore') {
      if (!series?.recurrence) return false;
      const exceptions = { ...series.recurrence.exceptions };
      const restoredDate = occurrence.date.slice(0, 10);
      if (restoredDate !== preview.occurrenceDate) exceptions[preview.occurrenceDate] = restoredDate;
      else delete exceptions[preview.occurrenceDate];
      series.recurrence = { ...series.recurrence, exceptions };
      occurrence.cancelledOccurrence = false;
      persist();
    }
    meetingOccurrencePreview.value = null;
    if (action === 'record') openMeeting(occurrence.id);
    return true;
  }

  function deleteMeeting(meetingId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const mtg = meetings.value.find((m) => m.id === meetingId);
    if (!mtg) return;
    if (mtg.cancelledOccurrence || mtg.cancelledSeries) {
      pushToast('已取消的会议保留在会议历史中', 'info');
      return;
    }
    if (mtg.seriesId && mtg.occurrenceDate) {
      const series = meetings.value.find((meeting) => meeting.id === mtg.seriesId);
      if (series?.recurrence) series.recurrence = { ...series.recurrence, exceptions: {
        ...series.recurrence.exceptions, [mtg.occurrenceDate]: null,
      } };
      mtg.cancelledOccurrence = true;
      persist();
      pushToast('已取消本次会议，纪要及工时仍保留在会议列表', 'info');
      return;
    }
    if (mtg.recurrence) {
      // Keep the series record, its exceptions and all attached evidence, but
      // stop generating future calendar events. Materialized instances remain.
      mtg.cancelledSeries = true;
      persist();
      pushToast('已停止该会议系列，已有场次、纪要及工时仍保留', 'info');
      return;
    }
    for (const worklog of worklogs.value) {
      if (worklog.meetingId !== mtg.id) continue;
      worklog.meetingTitle = mtg.title;
      const date = meetingWorklogDate(mtg, worklog.meetingOccurrenceDate, meetings.value);
      if (date) worklog.meetingActualDate = date;
    }
    meetings.value = meetings.value.filter((m) => m.id !== meetingId);
    for (const note of notes.value) {
      if (note.linkedMeetingIds?.includes(meetingId)) {
        note.linkedMeetingIds = note.linkedMeetingIds.filter((id) => id !== meetingId);
      }
    }
    if (selectedMeetingId.value === meetingId) {
      selectedMeetingId.value = meetings.value[0]?.id ?? '';
    }
    persist();
    pushToast(`已删除会议「${mtg.title}」（已转化的事项与历史完整保留）`, 'info');
  }

  function addMeetingCandidate(
    meetingId: string,
    ownerId: string,
    text: string,
    targetItemId = '',
    projectId?: string,
    extra?: {
      itemType?: CanonicalWorkItemType;
      dueDate?: string;
      parentId?: string | null;
      contractModuleId?: string;
    }
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const mtg = meetings.value.find((m) => m.id === meetingId);
    if (!mtg || !text.trim()) return;
    const resolvedProjectId =
      projectId !== undefined
        ? projectId
        : (mtg.projectId || mtg.relatedProjectIds[0] || activeTab.value.projectId || '');
    let candId = createChildId('MC');
    while (mtg.candidates.some((c) => c.id === candId)) {
      candId = createChildId('MC');
    }
    const mode: MeetingCandidate['mode'] = targetItemId ? 'append' : 'new';
    const itemType: CanonicalWorkItemType = extra?.itemType === '需求' ? '需求' : '任务';
    const dueDate = extra?.dueDate?.trim() || '';
    const parentId = extra?.parentId || null;
    const contractModuleId = extra?.contractModuleId?.trim() || '';
    registerTemporaryMentions(text);
    mtg.candidates.push({
      id: candId,
      projectId: resolvedProjectId,
      ownerId: ownerId || 'U-ME',
      text: text.trim(),
      targetItemId,
      mode,
      itemType,
      ...(dueDate ? { dueDate } : {}),
      ...(parentId ? { parentId } : {}),
      ...(contractModuleId ? { contractModuleId } : {}),
      confirmed: false,
    });
    syncMeetingMentionsInternal(mtg);
    persist();
    pushToast('已添加待确认会议行动项', 'info');
  }

  function updateMeetingCandidate(
    meetingId: string,
    candidateId: string,
    patch: Partial<
      Pick<
        MeetingCandidate,
        'projectId' | 'ownerId' | 'text' | 'targetItemId' | 'mode' | 'itemType' | 'dueDate' | 'parentId' | 'contractModuleId'
      >
    >
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const mtg = meetings.value.find((m) => m.id === meetingId);
    const cand = mtg?.candidates.find((c) => c.id === candidateId);
    if (!mtg || !cand) return;

    if (patch.projectId !== undefined) cand.projectId = patch.projectId;
    if (patch.ownerId !== undefined) cand.ownerId = patch.ownerId || 'U-ME';
    if (patch.text !== undefined) {
      cand.text = patch.text;
      registerTemporaryMentions(patch.text);
    }
    if (patch.mode !== undefined) cand.mode = patch.mode;
    if (patch.targetItemId !== undefined) {
      cand.targetItemId = patch.targetItemId;
      if (patch.mode === undefined) {
        cand.mode = patch.targetItemId ? 'append' : 'new';
      }
    }
    if (cand.mode === 'new' && patch.mode === 'new' && patch.targetItemId === undefined) {
      cand.targetItemId = '';
    }
    if (patch.itemType !== undefined) cand.itemType = patch.itemType;
    if (patch.dueDate !== undefined) cand.dueDate = patch.dueDate;
    if (patch.parentId !== undefined) cand.parentId = patch.parentId;
    if (patch.contractModuleId !== undefined) cand.contractModuleId = patch.contractModuleId;

    if (patch.text !== undefined || patch.dueDate !== undefined || patch.projectId !== undefined || patch.targetItemId !== undefined) {
      syncMeetingMentionsInternal(mtg);
    }
    persist();
  }

  function updateMeetingCandidateProject(meetingId: string, candidateId: string, projectId: string): void {
    updateMeetingCandidate(meetingId, candidateId, { projectId });
  }

  const reopenedDeletedMeetingCandidates = ref(new Set<string>());
  function deletedMeetingCandidateKey(meetingId: string, candidateId: string): string {
    return JSON.stringify([activeWorkspaceUid, meetingId, candidateId]);
  }
  function isDeletedMeetingCandidateBeingHandled(meetingId: string, candidateId: string): boolean {
    return reopenedDeletedMeetingCandidates.value.has(deletedMeetingCandidateKey(meetingId, candidateId));
  }
  function resumeDeletedMeetingCandidate(meetingId: string, candidateId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const candidate = meetings.value.find((entry) => entry.id === meetingId)?.candidates.find((entry) => entry.id === candidateId);
    if (!candidate || candidate.confirmed || candidate.targetItemId || !candidate.deletedTargetItemTitle) return;
    reopenedDeletedMeetingCandidates.value.add(deletedMeetingCandidateKey(meetingId, candidateId));
  }

  function removeMeetingCandidate(meetingId: string, candidateId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const meeting = meetings.value.find((entry) => entry.id === meetingId);
    const index = meeting?.candidates.findIndex((entry) => entry.id === candidateId) ?? -1;
    if (!meeting || index < 0) return;
    meeting.candidates.splice(index, 1);
    reopenedDeletedMeetingCandidates.value.delete(deletedMeetingCandidateKey(meetingId, candidateId));
    persist();
    pushToast('已删除会议行动项，关联事项和推进记录保留', 'info');
  }

  // --------------------------------------------------------------------------
  // Contracts (Bi-directional Receivable/Payable + Arbitrary Batches + No Fake Data)
  // --------------------------------------------------------------------------
  function createContract(input: {
    projectId: string;
    direction?: ContractDirection;
    name: string;
    code?: string;
    vendor?: string;
    totalAmount: number;
  }): Contract {
    if (!ensureWorkspaceWritable()) return null as unknown as Contract;
    const id = allocateId('CT', contracts.value.map((c) => c.id));
    const total = Math.max(0, Number(input.totalAmount) || 0);
    const ct: Contract = {
      id,
      projectId: input.projectId || '',
      direction: input.direction || 'receivable',
      code: input.code?.trim() || `HT-${new Date().getFullYear()}-${id.slice(3)}`,
      version: 'V1.0',
      name: input.name.trim(),
      vendor: input.vendor?.trim() || '合作方单位',
      totalAmount: total,
      paidAmount: 0,
      signDate: todayStr(),
      modules: [],
      clauses: [],
      // No fake 30/40/30 installments or fake vouchers! Start clean and let user add real batches.
      installments: [],
    };
    contracts.value.unshift(ct);
    selectedContractId.value = id;
    persist();
    pushToast(`已登记${ct.direction === 'payable' ? '付款' : '收款'}合同「${ct.name}」`, 'success');
    return ct;
  }

  function inFlightDirKey(workspaceUid: string, itemId: string): string {
    return `${workspaceUid}::${itemId}`;
  }

  function getInFlightMaterializingDir(
    itemId: string
  ): { dir: string; rootPath: string; count: number } | undefined {
    return inFlightMaterializingDirs.get(inFlightDirKey(activeWorkspaceUid, itemId));
  }

  function hasMaterializedFilesInWorkDir(
    w: WorkItem,
    relOrAbsDir: string,
    projRootPath?: string
  ): boolean {
    const normDir = normalizeBoundFolderPath(relOrAbsDir);
    if (!normDir) return false;
    if (getInFlightMaterializingDir(w.id)) return true;
    const normRoot = projRootPath?.trim() ? normalizeBoundFolderPath(projRootPath.trim()) : '';
    const fullAbsDir = isLocalAbsolutePath(normDir)
      ? normDir
      : normRoot
        ? normalizeBoundFolderPath(`${normRoot}/${normDir}`)
        : '';
    return files.value.some((f) => {
      const fWorkDir = f.workItemDir ? normalizeBoundFolderPath(f.workItemDir) : '';
      if (fWorkDir && (fWorkDir === normDir || (fullAbsDir && fWorkDir === fullAbsDir))) return true;
      const fRel = f.relativePath ? normalizeBoundFolderPath(f.relativePath) : '';
      if (f.projectId === w.projectId && fRel && (fRel === normDir || fRel.startsWith(`${normDir}/`))) return true;
      const fAbs = f.absolutePath ? normalizeBoundFolderPath(f.absolutePath) : '';
      if (fullAbsDir && fAbs && (fAbs === fullAbsDir || fAbs.startsWith(`${fullAbsDir}/`))) return true;
      return false;
    });
  }

  function pinMaterializedWorkItemDirs(): void {
    const itemById = new Map<string, WorkItem>(workItems.value.map((w) => [w.id, w]));
    for (const w of workItems.value) {
      if (w.boundFolderPath && w.boundFolderPath.trim()) continue;
      const inFlight = getInFlightMaterializingDir(w.id);
      if (inFlight) {
        const normInFlight = normalizeBoundFolderPath(inFlight.dir);
        if (normInFlight) {
          w.boundFolderPath = normInFlight;
          w.expectedFolderPath = normInFlight;
        }
        continue;
      }
      const curDir = normalizeBoundFolderPath(
        computeExpectedWorkItemRelativeDir(w, itemById, contracts.value)
      );
      if (!curDir) continue;
      const proj = getProject(w.projectId);
      if (hasMaterializedFilesInWorkDir(w, curDir, proj?.rootPath)) {
        w.boundFolderPath = curDir;
        w.expectedFolderPath = curDir;
      }
    }
  }

  function updateContract(
    contractId: string,
    patch: {
      projectId?: string;
      direction?: ContractDirection;
      code?: string;
      version?: string;
      name?: string;
      vendor?: string;
      totalAmount?: number;
      signDate?: string;
    }
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct) return;
    if (patch.name !== undefined && patch.name.trim()) {
      pinMaterializedWorkItemDirs();
      ct.name = patch.name.trim();
    }
    if (patch.code !== undefined && patch.code.trim()) ct.code = patch.code.trim();
    if (patch.vendor !== undefined) ct.vendor = patch.vendor.trim() || '合作方单位';
    if (patch.direction !== undefined) ct.direction = patch.direction;
    if (patch.projectId !== undefined) {
      ct.projectId = patch.projectId;
      for (const ms of milestones.value) {
        if (ms.contractId === ct.id && ms.projectId !== ct.projectId) {
          ms.contractId = '';
          ms.contractModuleId = '';
        }
      }
    }
    if (patch.signDate !== undefined && patch.signDate.trim()) ct.signDate = patch.signDate.trim();
    if (patch.totalAmount !== undefined && Number.isFinite(patch.totalAmount) && patch.totalAmount >= 0) {
      ct.totalAmount = Number(patch.totalAmount);
    }
    if (patch.version !== undefined && patch.version.trim()) {
      const nextVer = patch.version.trim();
      ct.version = nextVer;
      for (const w of workItems.value) {
        if (w.contractRef && w.contractRef.contractId === contractId) {
          w.contractRef = { ...w.contractRef, version: nextVer };
        }
      }
    }
    persist();
    pushToast(`已更新合同「${ct.name}」信息`, 'success');
  }

  function deleteContract(contractId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct) return;
    const remainingModIds = new Set(
      contracts.value
        .filter((c) => c.id !== contractId)
        .flatMap((c) => (c.modules ?? []).map((m) => m.id))
    );
    const removedModIds = new Set(
      (ct.modules ?? []).map((m) => m.id).filter((id) => !remainingModIds.has(id))
    );
    contracts.value = contracts.value.filter((c) => c.id !== contractId);
    for (const w of workItems.value) {
      if (w.contractRef?.contractId === contractId) {
        w.contractRef = null;
      }
      if (w.contractId === contractId || (w.contractModuleId && removedModIds.has(w.contractModuleId))) {
        w.contractId = '';
        w.contractModuleId = '';
        w.contractScope = 'out';
      }
    }
    for (const wl of worklogs.value) {
      if (wl.contractId === contractId || (wl.contractModuleId && removedModIds.has(wl.contractModuleId))) {
        wl.contractId = '';
        wl.contractModuleId = '';
        wl.contractScope = 'out';
      }
    }
    for (const ms of milestones.value) {
      if (ms.contractId === contractId || (ms.contractModuleId && removedModIds.has(ms.contractModuleId))) {
        ms.contractId = '';
        ms.contractModuleId = '';
      }
    }
    if (selectedContractId.value === contractId) {
      selectedContractId.value = contracts.value[0]?.id ?? '';
    }
    persist();
    pushToast(`已删除合同「${ct.name}」并同步清理事项条款关联`, 'info');
  }

  function addContractModule(
    contractId: string,
    input: { parentId?: string | null; code?: string; name: string; scope?: ContractScope; description?: string }
  ): ContractModule | null {
    if (!ensureWorkspaceWritable()) return null;
    const ct = contracts.value.find((c) => c.id === contractId);
    const cleanName = input.name.trim();
    if (!ct || !cleanName) return null;
    if (!Array.isArray(ct.modules)) ct.modules = [];
    const existingIds = contracts.value.flatMap((c) => (c.modules ?? []).map((m) => m.id));
    const id = allocateId('MOD', existingIds);
    const parentId = input.parentId ?? null;
    if (parentId) {
      const parentExists = ct.modules.some((m) => m.id === parentId);
      if (!parentExists || !canSetParent(ct.modules, id, parentId)) {
        pushToast('所选上级功能模块无效或存在循环嵌套', 'warn');
        return null;
      }
    }
    const mod: ContractModule = {
      id,
      contractId,
      parentId,
      code: (input.code ?? '').trim(),
      name: cleanName,
      scope: input.scope === 'out' ? 'out' : 'in',
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      sortOrder: ct.modules.length + 1,
    };
    ct.modules.push(mod);
    persist();
    pushToast(`已新增合同功能模块「${mod.name}」`, 'success');
    return mod;
  }

  function updateContractModule(
    contractId: string,
    moduleId: string,
    patch: Partial<Pick<ContractModule, 'parentId' | 'code' | 'name' | 'scope' | 'description'>>
  ): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const ct = contracts.value.find((c) => c.id === contractId);
    const mod = ct?.modules?.find((m) => m.id === moduleId);
    if (!ct || !mod || !Array.isArray(ct.modules)) return false;
    if (patch.parentId !== undefined) {
      const nextParent = patch.parentId ?? null;
      if (nextParent) {
        const parentExists = ct.modules.some((m) => m.id === nextParent);
        if (!parentExists || !canSetParent(ct.modules, moduleId, nextParent)) {
          pushToast('不能将自身或下级模块设为上级模块（已拦截循环嵌套）', 'warn');
          return false;
        }
      }
      pinMaterializedWorkItemDirs();
      mod.parentId = nextParent;
    } else if (patch.code !== undefined || (patch.name !== undefined && patch.name.trim())) {
      pinMaterializedWorkItemDirs();
    }
    if (patch.code !== undefined) mod.code = patch.code.trim();
    if (patch.name !== undefined && patch.name.trim()) mod.name = patch.name.trim();
    if (patch.description !== undefined) mod.description = patch.description.trim() || undefined;
    let scopeChanged = false;
    if (patch.scope !== undefined && patch.scope !== mod.scope) {
      mod.scope = patch.scope === 'out' ? 'out' : 'in';
      scopeChanged = true;
    }
    persist();
    pushToast(
      scopeChanged
        ? `已更新功能模块「${mod.name}」（范围已调整为「${mod.scope === 'in' ? '合同内' : '合同外'}」）`
        : `已更新功能模块「${mod.name}」`,
      'success'
    );
    return true;
  }

  function deleteContractModule(contractId: string, moduleId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct || !Array.isArray(ct.modules)) return;
    const target = ct.modules.find((m) => m.id === moduleId);
    if (!target) return;
    const promotedParentId = target.parentId ?? null;
    for (const m of ct.modules) {
      if (m.parentId === moduleId) {
        m.parentId = promotedParentId;
      }
    }
    ct.modules = ct.modules.filter((m) => m.id !== moduleId);
    for (const w of workItems.value) {
      if (w.contractModuleId === moduleId) {
        w.contractModuleId = '';
      }
    }
    for (const wl of worklogs.value) {
      if (wl.contractModuleId === moduleId) {
        wl.contractModuleId = '';
      }
    }
    for (const ms of milestones.value) {
      if (ms.contractId === contractId && ms.contractModuleId === moduleId) ms.contractModuleId = '';
    }
    persist();
    pushToast(`已删除功能模块「${target.name}」（子模块已上提，关联事项与工时已保留）`, 'info');
  }

  function importContractModuleDrafts(
    contractId: string,
    drafts: ParsedModuleDraft[],
    mode: 'merge' | 'replace' = 'merge',
    options?: { explicitIdMap?: Record<number, string | null> }
  ): {
    imported: number;
    preserved: number;
    unlinked: number;
    ambiguous?: boolean;
    ambiguousItems?: AmbiguousModuleDraftCandidate[];
  } {
    if (!ensureWorkspaceWritable()) return { imported: 0, preserved: 0, unlinked: 0 };
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct) return { imported: 0, preserved: 0, unlinked: 0 };
    if (!Array.isArray(drafts) || drafts.length === 0) {
      pushToast('未解析到有效的功能模块数据', 'warn');
      return { imported: 0, preserved: 0, unlinked: 0 };
    }
    const existingModules = Array.isArray(ct.modules) ? [...ct.modules] : [];
    const existingIds = new Set(existingModules.map((m) => m.id));
    const hasTransferIdentity = drafts.some((draft) => draft.transferKey !== undefined || draft.parentTransferKey !== undefined);
    const transferDrafts = new Map<string, ParsedModuleDraft>();
    if (hasTransferIdentity) {
      for (const draft of drafts) {
        const key = (draft.transferKey ?? '').trim();
        if (typeof draft.transferKey !== 'string' || typeof draft.parentTransferKey !== 'string' || !key || key.length > 128 || transferDrafts.has(key)) {
          pushToast('导入失败：导出行标识缺失、过长或重复，未修改合同功能模块', 'error');
          return { imported: 0, preserved: 0, unlinked: 0 };
        }
        transferDrafts.set(key, draft);
      }
      for (const draft of drafts) {
        const seen = new Set<string>();
        let current: ParsedModuleDraft | undefined = draft;
        while (current) {
          const key = (current.transferKey ?? '').trim();
          if (seen.has(key)) {
            pushToast('导入失败：导出行标识存在循环层级，未修改合同功能模块', 'error');
            return { imported: 0, preserved: 0, unlinked: 0 };
          }
          seen.add(key);
          const parentKey = (current.parentTransferKey ?? '').trim();
          if (!parentKey) break;
          current = transferDrafts.get(parentKey);
          if (!current) {
            pushToast('导入失败：上级导出行标识不存在，未修改合同功能模块', 'error');
            return { imported: 0, preserved: 0, unlinked: 0 };
          }
        }
      }
    }
    const pathPart = (name: string): string => hasTransferIdentity
      ? name.replace(/%/g, '%25').replace(/\//g, '%2F')
      : name;

    // Build lookup indexes on existing modules:
    // a) Non-empty and unique code.trim()
    const codeCounts = new Map<string, number>();
    for (const m of existingModules) {
      const c = (m.code ?? '').trim();
      if (c) codeCounts.set(c, (codeCounts.get(c) ?? 0) + 1);
    }
    const uniqueCodeToExisting = new Map<string, ContractModule>();
    for (const m of existingModules) {
      const c = (m.code ?? '').trim();
      if (c && codeCounts.get(c) === 1) uniqueCodeToExisting.set(c, m);
    }

    // b) Full hierarchical name path in the old tree (e.g. "商品管理/商品标准化")
    const existingPathById = new Map<string, string>();
    const pathToExisting = new Map<string, ContractModule[]>();
    for (const entry of flattenHierarchyTree(existingModules, (m) => (m.name ?? '').trim())) {
      const fullPath = entry.pathNames.map((s) => pathPart(s.trim())).filter(Boolean).join('/');
      if (!fullPath) continue;
      existingPathById.set(entry.node.id, fullPath);
      const list = pathToExisting.get(fullPath) ?? [];
      list.push(entry.node);
      pathToExisting.set(fullPath, list);
    }

    // Helper to compute hierarchical path for drafts even when pathKey wasn't populated
    const draftByCode = new Map<string, ParsedModuleDraft>();
    for (const d of drafts) {
      const c = (d.code ?? '').trim();
      if (c && !draftByCode.has(c)) draftByCode.set(c, d);
    }
    const getDraftPath = (d: ParsedModuleDraft): string => {
      if (hasTransferIdentity) {
        const parts: string[] = [];
        let current: ParsedModuleDraft | undefined = d;
        while (current) {
          const name = (current.name ?? '').trim();
          if (name) parts.unshift(pathPart(name));
          current = current.parentTransferKey ? transferDrafts.get(current.parentTransferKey.trim()) : undefined;
        }
        return parts.join('/');
      }
      if (d.pathKey && d.pathKey.trim()) return d.pathKey.trim();
      const parts: string[] = [];
      const seen = new Set<string>();
      let cur: ParsedModuleDraft | undefined = d;
      while (cur) {
        const name = (cur.name ?? '').trim();
        if (name) parts.unshift(name);
        const pCode = (cur.parentCode ?? '').trim();
        if (!pCode || seen.has(pCode)) break;
        seen.add(pCode);
        cur = draftByCode.get(pCode);
      }
      return parts.join('/');
    };

    // 1) Pre-check for duplicate explicit codes & ambiguous paths with linked items/worklogs
    const seenExplicitCodes = new Set<string>();
    const validDraftEntries: Array<{ idx: number; draft: ParsedModuleDraft; cleanCode: string; cleanName: string; draftPath: string }> = [];
    for (let idx = 0; idx < drafts.length; idx += 1) {
      const d = drafts[idx];
      const cleanName = (d.name ?? '').trim();
      if (!cleanName) continue;
      const cleanCode = (d.code ?? '').trim();
      if (!hasTransferIdentity && d.codeSource !== 'auto' && cleanCode) {
        if (seenExplicitCodes.has(cleanCode)) {
          pushToast(`导入失败：存在重复的模块编码「${cleanCode}」，请修正后重试`, 'error');
          return { imported: 0, preserved: 0, unlinked: 0 };
        }
        seenExplicitCodes.add(cleanCode);
      }
      validDraftEntries.push({
        idx,
        draft: d,
        cleanCode,
        cleanName,
        draftPath: getDraftPath(d),
      });
    }

    const incomingPathCounts = new Map<string, number>();
    for (const entry of validDraftEntries) {
      if (entry.draftPath) incomingPathCounts.set(entry.draftPath, (incomingPathCounts.get(entry.draftPath) ?? 0) + 1);
    }

    const linkedModuleIds = new Set<string>(
      [...workItems.value.map((w) => w.contractModuleId), ...worklogs.value.map((wl) => wl.contractModuleId), ...milestones.value.map((ms) => ms.contractModuleId)].filter(
        (id): id is string => Boolean(id)
      )
    );

    for (const entry of validDraftEntries) {
      if (!entry.draftPath) continue;
      const existingAtPath = pathToExisting.get(entry.draftPath) ?? [];
      if (hasTransferIdentity && existingAtPath.length > 0 && (existingAtPath.length > 1 || (incomingPathCounts.get(entry.draftPath) ?? 0) > 1)) {
        pushToast(`导入已阻断：模块路径「${entry.draftPath}」存在重名歧义，不能自动匹配已有模块`, 'error');
        return { imported: 0, preserved: 0, unlinked: 0 };
      }
      if (existingAtPath.length > 1 && existingAtPath.some((m) => linkedModuleIds.has(m.id))) {
        const disambiguated =
          entry.draft.codeSource !== 'auto' &&
          entry.cleanCode !== '' &&
          existingAtPath.filter((m) => m.codeSource !== 'auto' && (m.code ?? '').trim() === entry.cleanCode).length === 1;
        if (!disambiguated) {
          pushToast(
            `导入已阻断：模块路径「${entry.draftPath}」存在重名歧义且关联了已有事项或工时，请补充唯一稳定编码后再导入`,
            'error'
          );
          return { imported: 0, preserved: 0, unlinked: 0 };
        }
      }
    }

    // 2) Two-pass deterministic matching (with optional explicit user disambiguation)
    const incomingPathSet = new Set(incomingPathCounts.keys());

    const usedExistingIds = new Set<string>();
    const matchedByDraftIndex = new Map<number, ContractModule>();
    const explicitlyNewDraftIndices = new Set<number>();
    const explicitIdMap = options?.explicitIdMap;

    if (explicitIdMap) {
      for (const entry of validDraftEntries) {
        if (!Object.prototype.hasOwnProperty.call(explicitIdMap, entry.idx)) continue;
        const mappedId = explicitIdMap[entry.idx];
        if (mappedId === null || mappedId === '' || mappedId === '__NEW__') {
          explicitlyNewDraftIndices.add(entry.idx);
          continue;
        }
        const targetExisting = existingModules.find((m) => m.id === mappedId);
        if (!targetExisting) {
          pushToast(`导入失败：指定的映射原模块「${mappedId}」不存在`, 'error');
          return { imported: 0, preserved: 0, unlinked: 0 };
        }
        if (usedExistingIds.has(targetExisting.id)) {
          pushToast(`导入失败：多个导入行不能同时映射到同一个原模块「${targetExisting.name}」`, 'error');
          return { imported: 0, preserved: 0, unlinked: 0 };
        }
        matchedByDraftIndex.set(entry.idx, targetExisting);
        usedExistingIds.add(targetExisting.id);
      }
    }

    // Pass 1: Hierarchical Path Match (immune to auto-code / row-order shifts)
    const pass1Pairs: Array<[number, ContractModule]> = [];
    for (const entry of validDraftEntries) {
      if (matchedByDraftIndex.has(entry.idx) || explicitlyNewDraftIndices.has(entry.idx)) continue;
      if (!entry.draftPath || (incomingPathCounts.get(entry.draftPath) ?? 0) !== 1) continue;
      const candidates = (pathToExisting.get(entry.draftPath) ?? []).filter((m) => !usedExistingIds.has(m.id));
      if (candidates.length !== 1) continue;
      const cand = candidates[0];
      if (hasTransferIdentity && entry.cleanCode !== (cand.code ?? '').trim()) {
        pushToast(`导入已阻断：模块路径「${entry.draftPath}」的编码与已有模块不一致，不能自动确认是否为同一模块`, 'error');
        return { imported: 0, preserved: 0, unlinked: 0 };
      }
      matchedByDraftIndex.set(entry.idx, cand);
      usedExistingIds.add(cand.id);
      pass1Pairs.push([entry.idx, cand]);
    }

    const pass1MatchedExistingIds = new Set(usedExistingIds);
    const unmatchedAfterPass1 = existingModules.filter((m) => !pass1MatchedExistingIds.has(m.id));

    // Pass 2: Explicit Stable Code Match for Renamed Modules
    // Allow explicit `模块编码` (`codeSource !== 'auto'`) rename preservation,
    // while blocking ambiguous pure-numeric multi-module reorder / row-deletion + rename collisions.
    const hasCodeShiftInPass1 = pass1Pairs.some(([dIdx, oldMod]) => {
      const d = drafts[dIdx];
      const newC = (d?.code ?? '').trim();
      const oldC = (oldMod.code ?? '').trim();
      return Boolean(newC && oldC && newC !== oldC);
    });
    const isPureNumericOutlineCode = (code: string): boolean => /^\d+(?:[.-]\d+)*$/.test(code.trim());
    const ambiguousItems: AmbiguousModuleDraftCandidate[] = [];

    for (const entry of validDraftEntries) {
      if (matchedByDraftIndex.has(entry.idx) || explicitlyNewDraftIndices.has(entry.idx)) continue;
      if (hasTransferIdentity || !entry.cleanCode || entry.draft.codeSource === 'auto') continue;
      const byCode = uniqueCodeToExisting.get(entry.cleanCode);
      if (byCode && !usedExistingIds.has(byCode.id) && byCode.codeSource !== 'auto') {
        const oldPath = existingPathById.get(byCode.id) ?? '';
        if (!oldPath || !incomingPathSet.has(oldPath)) {
          if (isPureNumericOutlineCode(entry.cleanCode)) {
            const otherUnmatched = unmatchedAfterPass1.filter((m) => m.id !== byCode.id);
            if (hasCodeShiftInPass1 || otherUnmatched.length > 0) {
              ambiguousItems.push({
                draftIndex: entry.idx,
                code: entry.cleanCode,
                name: entry.cleanName,
                draftPath: entry.draftPath,
                candidateModules: unmatchedAfterPass1.map((m) => ({
                  id: m.id,
                  code: (m.code ?? '').trim(),
                  name: m.name,
                  path: existingPathById.get(m.id) ?? m.name,
                  linked: linkedModuleIds.has(m.id),
                })),
              });
              continue;
            }
          }
          matchedByDraftIndex.set(entry.idx, byCode);
          usedExistingIds.add(byCode.id);
        }
      }
    }

    if (hasTransferIdentity && mode === 'replace' &&
      validDraftEntries.some((entry) => !matchedByDraftIndex.has(entry.idx)) &&
      existingModules.some((mod) => !usedExistingIds.has(mod.id) && linkedModuleIds.has(mod.id))) {
      pushToast('导入已阻断：存在未匹配的新行和关联了事项或工时的旧模块，无法安全判断对应关系', 'error');
      return { imported: 0, preserved: 0, unlinked: 0 };
    }

    if (ambiguousItems.length > 0) {
      const first = ambiguousItems[0];
      pushToast(
        `导入已阻断：数字编码「${first.code} ${first.name}」同时发生多模块变更/重排与改名，无法自动判断对应原模块，请确认模块映射或使用稳定编码后再导入`,
        'error'
      );
      return {
        imported: 0,
        preserved: 0,
        unlinked: 0,
        ambiguous: true,
        ambiguousItems,
      };
    }

    let preserved = 0;
    let unlinked = 0;

    if (mode === 'replace') {
      pinMaterializedWorkItemDirs();
      const nextModules: ContractModule[] = [];
      const survivingIds = new Set<string>();
      const codeToNewId = new Map<string, string>();
      const pathToNewId = new Map<string, string>();
      const builtEntries: Array<{ parentCode: string; draftPath: string; transferKey: string; parentTransferKey: string; mod: ContractModule }> = [];
      const transferToNewId = new Map<string, string>();

      for (const entry of validDraftEntries) {
        const { idx, draft: d, cleanCode, cleanName, draftPath } = entry;
        const cleanDesc = (d.description ?? '').trim();
        const nextScope: ContractScope = d.scope === 'out' ? 'out' : 'in';
        const nextCodeSource: 'explicit' | 'auto' =
          d.codeSource === 'auto' ? 'auto' : cleanCode ? 'explicit' : 'auto';

        const matched = matchedByDraftIndex.get(idx);
        let mod: ContractModule;
        if (matched) {
          survivingIds.add(matched.id);
          preserved += 1;
          matched.contractId = contractId;
          matched.parentId = null;
          matched.code = cleanCode;
          matched.codeSource = nextCodeSource;
          matched.name = cleanName;
          matched.scope = nextScope;
          if (cleanDesc) matched.description = cleanDesc;
          else delete matched.description;
          matched.sortOrder = nextModules.length + 1;
          mod = matched;
        } else {
          const allExistingIds = [
            ...contracts.value.flatMap((c) => (c.modules ?? []).map((m) => m.id)),
            ...nextModules.map((m) => m.id),
          ];
          const newId = allocateId('MOD', allExistingIds);
          mod = {
            id: newId,
            contractId,
            parentId: null,
            code: cleanCode,
            codeSource: nextCodeSource,
            name: cleanName,
            scope: nextScope,
            ...(cleanDesc ? { description: cleanDesc } : {}),
            sortOrder: nextModules.length + 1,
          };
        }

        nextModules.push(mod);
        if (cleanCode) codeToNewId.set(cleanCode, mod.id);
        if (draftPath) pathToNewId.set(draftPath, mod.id);
        const transferKey = (d.transferKey ?? '').trim();
        if (transferKey) transferToNewId.set(transferKey, mod.id);
        builtEntries.push({ parentCode: (d.parentCode ?? '').trim(), draftPath, transferKey, parentTransferKey: (d.parentTransferKey ?? '').trim(), mod });
      }

      ct.modules = nextModules;
      for (const entry of builtEntries) {
        let pid = hasTransferIdentity
          ? (entry.parentTransferKey ? transferToNewId.get(entry.parentTransferKey) : undefined)
          : (entry.parentCode ? codeToNewId.get(entry.parentCode) : undefined);
        if (!hasTransferIdentity && !pid && entry.draftPath.includes('/')) {
          const parentPath = entry.draftPath.slice(0, entry.draftPath.lastIndexOf('/'));
          pid = pathToNewId.get(parentPath);
        }
        if (pid && canSetParent(ct.modules, entry.mod.id, pid)) {
          entry.mod.parentId = pid;
        }
      }

      const removedIds = new Set<string>();
      for (const oldId of existingIds) {
        if (!survivingIds.has(oldId)) removedIds.add(oldId);
      }
      if (removedIds.size > 0) {
        for (const w of workItems.value) {
          if (w.contractModuleId && removedIds.has(w.contractModuleId)) {
            w.contractModuleId = '';
            unlinked += 1;
          }
        }
        for (const wl of worklogs.value) {
          if (wl.contractModuleId && removedIds.has(wl.contractModuleId)) {
            wl.contractModuleId = '';
            unlinked += 1;
          }
        }
        for (const ms of milestones.value) {
          if (ms.contractId === contractId && ms.contractModuleId && removedIds.has(ms.contractModuleId)) {
            ms.contractModuleId = '';
            unlinked += 1;
          }
        }
      }

      persist();
      pushToast(
        preserved > 0
          ? `已覆盖导入 ${nextModules.length} 个合同功能模块（保留 ${preserved} 个既有模块 ID 与工作关联）`
          : `已覆盖导入 ${nextModules.length} 个合同功能模块`,
        'success'
      );
      return { imported: nextModules.length, preserved, unlinked };
    }

    // mode === 'merge': build candidate merged list without mutating ct.modules or idSequences in place first
    const candidateModules: ContractModule[] = existingModules.map((m) => ({ ...m }));
    const candidateById = new Map<string, ContractModule>(candidateModules.map((m) => [m.id, m]));
    const tempSeqMap: Record<string, number> = { ...idSequences.value };
    const allOtherContractModIds = contracts.value
      .filter((c) => c.id !== contractId)
      .flatMap((c) => (c.modules ?? []).map((m) => m.id));
    const touchedIds = new Set<string>();

    const pathToId = new Map<string, string>();
    for (const [eid, ep] of existingPathById.entries()) {
      if (ep) pathToId.set(ep, eid);
    }

    const createdOrUpdated: Array<{ parentCode: string; draftPath: string; transferKey: string; parentTransferKey: string; mod: ContractModule }> = [];
    const transferToId = new Map<string, string>();
    for (const entry of validDraftEntries) {
      const { idx, draft: d, cleanCode, cleanName, draftPath } = entry;
      const cleanDesc = (d.description ?? '').trim();
      const nextScope: ContractScope = d.scope === 'out' ? 'out' : 'in';
      const nextCodeSource: 'explicit' | 'auto' =
        d.codeSource === 'auto' ? 'auto' : cleanCode ? 'explicit' : 'auto';

      const matched = matchedByDraftIndex.get(idx);
      const candHit = matched ? candidateById.get(matched.id) : undefined;
      if (candHit) {
        touchedIds.add(candHit.id);
        preserved += 1;
        if (cleanCode) {
          candHit.code = cleanCode;
          candHit.codeSource = nextCodeSource;
        }
        candHit.name = cleanName;
        candHit.scope = nextScope;
        if (cleanDesc) candHit.description = cleanDesc;
        if (draftPath) pathToId.set(draftPath, candHit.id);
        const transferKey = (d.transferKey ?? '').trim();
        if (transferKey) transferToId.set(transferKey, candHit.id);
        createdOrUpdated.push({ parentCode: (d.parentCode ?? '').trim(), draftPath, transferKey, parentTransferKey: (d.parentTransferKey ?? '').trim(), mod: candHit });
        continue;
      }

      const newId = allocateIdForSequenceMap(
        'MOD',
        [...allOtherContractModIds, ...candidateModules.map((m) => m.id)],
        tempSeqMap
      );
      const mod: ContractModule = {
        id: newId,
        contractId,
        parentId: null,
        code: cleanCode,
        codeSource: nextCodeSource,
        name: cleanName,
        scope: nextScope,
        ...(cleanDesc ? { description: cleanDesc } : {}),
        sortOrder: candidateModules.length + 1,
      };
      candidateModules.push(mod);
      candidateById.set(mod.id, mod);
      touchedIds.add(mod.id);
      if (draftPath) pathToId.set(draftPath, mod.id);
      const transferKey = (d.transferKey ?? '').trim();
      if (transferKey) transferToId.set(transferKey, mod.id);
      createdOrUpdated.push({ parentCode: (d.parentCode ?? '').trim(), draftPath, transferKey, parentTransferKey: (d.parentTransferKey ?? '').trim(), mod });
    }

    const codeToId = new Map<string, string>();
    for (const m of candidateModules) {
      if (touchedIds.has(m.id)) continue;
      const c = (m.code ?? '').trim();
      if (c) codeToId.set(c, m.id);
    }
    for (const entry of createdOrUpdated) {
      const c = (entry.mod.code ?? '').trim();
      if (c) codeToId.set(c, entry.mod.id);
    }

    if (hasTransferIdentity) {
      // Detach touched modules first, so valid reparenting cannot hit transient old-tree cycles.
      for (const entry of createdOrUpdated) entry.mod.parentId = null;
    }
    for (const entry of createdOrUpdated) {
      let pid = hasTransferIdentity
        ? (entry.parentTransferKey ? transferToId.get(entry.parentTransferKey) : undefined)
        : (entry.parentCode ? codeToId.get(entry.parentCode) : undefined);
      if (!hasTransferIdentity && !pid && entry.draftPath.includes('/')) {
        const parentPath = entry.draftPath.slice(0, entry.draftPath.lastIndexOf('/'));
        pid = pathToId.get(parentPath);
      }
      if (pid && canSetParent(candidateModules, entry.mod.id, pid)) {
        entry.mod.parentId = pid;
      }
    }

    // Check explicit code collisions before re-allocating colliding auto-codes
    const explicitByCode = new Map<string, ContractModule[]>();
    for (const m of candidateModules) {
      const c = (m.code ?? '').trim();
      if (!c || m.codeSource === 'auto') continue;
      const arr = explicitByCode.get(c) ?? [];
      arr.push(m);
      explicitByCode.set(c, arr);
    }
    for (const [dupCode, modsWithCode] of explicitByCode.entries()) {
      if (!hasTransferIdentity && modsWithCode.length > 1) {
        const retainedOther = modsWithCode.find((m) => !touchedIds.has(m.id)) ?? modsWithCode[0];
        pushToast(
          `合并导入已阻断：模块编码「${dupCode}」与合同中保留的既有模块「${retainedOther.name}」重复冲突，请调整编码或改用「覆盖重建」模式`,
          'error'
        );
        return { imported: 0, preserved: 0, unlinked: 0 };
      }
    }

    const claimedCodes = new Set<string>(explicitByCode.keys());
    const needsAutoRealloc = new Set<string>();
    for (const m of candidateModules) {
      if (!touchedIds.has(m.id) || m.codeSource !== 'auto') continue;
      const c = (m.code ?? '').trim();
      if (!c) continue;
      if (claimedCodes.has(c)) needsAutoRealloc.add(m.id);
      else claimedCodes.add(c);
    }
    for (const m of candidateModules) {
      if (touchedIds.has(m.id) || m.codeSource !== 'auto') continue;
      const c = (m.code ?? '').trim();
      if (!c) continue;
      if (claimedCodes.has(c)) needsAutoRealloc.add(m.id);
      else claimedCodes.add(c);
    }

    if (!hasTransferIdentity && needsAutoRealloc.size > 0) {
      for (const row of flattenHierarchyTree(candidateModules, (m) => m.name)) {
        if (!needsAutoRealloc.has(row.node.id)) continue;
        const parentMod = row.node.parentId ? candidateById.get(row.node.parentId) : undefined;
        const baseCode = (parentMod?.code ?? '').trim();
        let seq = 1;
        let nextAutoCode: string;
        if (row.node.parentId && baseCode) {
          while (claimedCodes.has(`${baseCode}.${String(seq).padStart(2, '0')}`)) {
            seq += 1;
          }
          nextAutoCode = `${baseCode}.${String(seq).padStart(2, '0')}`;
        } else {
          while (claimedCodes.has(String(seq).padStart(2, '0'))) {
            seq += 1;
          }
          nextAutoCode = String(seq).padStart(2, '0');
        }
        row.node.code = nextAutoCode;
        claimedCodes.add(nextAutoCode);
      }
    }

    const finalByCode = new Map<string, ContractModule>();
    for (const m of candidateModules) {
      const c = (m.code ?? '').trim();
      if (!c) continue;
      const prev = finalByCode.get(c);
      if (prev && !hasTransferIdentity) {
        const otherMod = !touchedIds.has(prev.id) ? prev : m;
        pushToast(
          `合并导入已阻断：模块编码「${c}」与合同中保留的既有模块「${otherMod.name}」重复冲突，请调整编码或改用「覆盖重建」模式`,
          'error'
        );
        return { imported: 0, preserved: 0, unlinked: 0 };
      }
      finalByCode.set(c, m);
    }

    pinMaterializedWorkItemDirs();
    idSequences.value = tempSeqMap;
    ct.modules = candidateModules;
    persist();
    pushToast(`已合并导入 ${createdOrUpdated.length} 个合同功能模块`, 'success');
    return { imported: createdOrUpdated.length, preserved, unlinked: 0 };
  }

  function importContractModulesBatch(
    contractId: string,
    rawText: string,
    mode: 'merge' | 'replace' = 'merge'
  ): number {
    if (!ensureWorkspaceWritable()) return 0;
    const drafts = parseContractModulesBatchText(rawText);
    return importContractModuleDrafts(contractId, drafts, mode).imported;
  }

  function exportContractModulesCsvText(contractId: string): string {
    const ct = contracts.value.find((c) => c.id === contractId);
    return exportContractModulesToCsv(ct?.modules ?? []);
  }

  function addContractInstallment(
    contractId: string,
    input: { name: string; amount: number | null; conditionText?: string; materialText?: string; teamName?: string }
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct || !input.name.trim()) return;
    const ins: PaymentInstallment = {
      id: createChildId('INS'),
      name: input.name.trim(),
      ...(input.teamName?.trim() ? { teamName: input.teamName.trim() } : {}),
      amount: input.amount !== null && Number.isFinite(input.amount) ? input.amount : null,
      status: '未填写',
      conditions: input.conditionText?.trim() ? [{ id: createChildId('COND'), text: input.conditionText.trim(), met: false }] : [],
      applyMaterials: input.materialText?.trim() ? [{ id: createChildId('MAT'), name: input.materialText.trim(), ready: false }] : [],
      extraMaterials: [],
      attachments: [],
      payments: [],
    };
    ct.installments.push(ins);
    persist();
    pushToast(`已新增批次「${ins.name}」`, 'success');
  }

  function deleteContractInstallment(contractId: string, installmentId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct) return;
    ct.installments = ct.installments.filter((i) => i.id !== installmentId);
    recalcContractPaidAmount(ct);
    persist();
    pushToast('已移除该付款批次', 'info');
  }

  function addInstallmentMaterial(
    contractId: string,
    installmentId: string,
    name: string,
    kind: 'apply' | 'extra' | 'condition' = 'apply'
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    if (!ins || !name.trim()) return;
    if (kind === 'condition') {
      ins.conditions.push({ id: createChildId('COND'), text: name.trim(), met: false });
    } else if (kind === 'extra') {
      if (!Array.isArray(ins.extraMaterials)) ins.extraMaterials = [];
      ins.extraMaterials.push({ id: createChildId('MAT'), name: name.trim(), ready: false });
    } else {
      ins.applyMaterials.push({ id: createChildId('MAT'), name: name.trim(), ready: false });
    }
    if (ins.status === '未填写') ins.status = '准备申请中';
    persist();
  }

  function toggleInstallmentExtraMaterial(contractId: string, installmentId: string, idx: number): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    const item = ins?.extraMaterials?.[idx];
    if (!item) return;
    item.ready = !item.ready;
    persist();
  }

  function recalcContractPaidAmount(ct: Contract): void {
    let paid = 0;
    for (const ins of ct.installments) {
      paid += ins.payments.reduce((s, p) => s + p.amount, 0);
    }
    ct.paidAmount = paid;
  }

  function recordInstallmentPayment(
    contractId: string,
    installmentId: string,
    input: { date: string; amount: number; channel: string; note: string }
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    if (!ct || !ins || !Number.isFinite(input.amount) || input.amount <= 0) return;
    ins.payments.push({
      id: createChildId('PAY'),
      date: input.date || todayStr(),
      amount: Number(input.amount),
      channel: input.channel.trim() || '银行转账',
      note: input.note.trim(),
    });
    const stagePaid = ins.payments.reduce((s, p) => s + p.amount, 0);
    if (ins.amount !== null && stagePaid >= ins.amount) {
      ins.status = '已结清';
    } else {
      ins.status = '部分收付';
    }
    recalcContractPaidAmount(ct);
    persist();
    pushToast(`已登记实付/实收流水 ¥${input.amount.toLocaleString()}`, 'success');
  }

  // --------------------------------------------------------------------------
  // Local Filesystem Relocation, Real Move/Rename, Unlink vs Trash
  // --------------------------------------------------------------------------
  /** Check a snapshot of the project's paths and persist only still-current results. */
  async function checkProjectFilePaths(projectId: string): Promise<{
    total: number;
    okCount: number;
    missing: number;
    skipped: number;
  } | null> {
    if (!ensureWorkspaceWritable() || !window.desktop?.checkPathsExist) return null;
    const originUid = activeWorkspaceUid;
    const originSampleMode = isSampleMode.value;
    const pending = files.value
      .filter((file) => file.projectId === projectId && file.absolutePath)
      .map((file) => ({ id: file.id, absolutePath: file.absolutePath! }));
    if (pending.length === 0) return { total: 0, okCount: 0, missing: 0, skipped: 0 };

    const checks = await window.desktop.checkPathsExist(pending.map((file) => file.absolutePath));
    // A late result must never update a different, reset or currently transitioning workspace.
    if (workspaceTransitionLabel.value || workspaceReadBlocked.value ||
        activeWorkspaceUid !== originUid || isSampleMode.value !== originSampleMode) return null;
    const liveFiles = new Map(files.value.map((file) => [file.id, file]));
    let okCount = 0;
    let missing = 0;
    let skipped = 0;
    let changed = false;
    for (const candidate of pending) {
      const file = liveFiles.get(candidate.id);
      const exists = checks[candidate.absolutePath];
      // A file may have been deleted, moved or rebound while the disk check was running.
      if (!file || file.projectId !== projectId || file.absolutePath !== candidate.absolutePath || typeof exists !== 'boolean') {
        skipped += 1;
        continue;
      }
      const status = exists ? 'ok' : 'missing';
      if (file.status !== status) {
        file.status = status;
        changed = true;
      }
      if (exists) okCount += 1;
      else missing += 1;
    }
    if (changed) persist();
    return { total: pending.length, okCount, missing, skipped };
  }

  async function relocateProjectRoot(projectId: string, newRootPath: string): Promise<BatchRelocateResult | null> {
    if (!ensureWorkspaceWritable()) return null;
    const proj = getProject(projectId);
    const batchRelocateFn = window.desktop?.batchRelocate;
    if (!proj || !batchRelocateFn) return null;
    const oldRootPath = proj.rootPath;
    const prepareMediaMove = window.desktop?.prepareProjectNoteMediaMove;
    const finishMediaMove = window.desktop?.finishProjectNoteMediaMove;
    const cancelMediaMove = window.desktop?.cancelProjectNoteMediaMove;
    if (!prepareMediaMove || !finishMediaMove || !cancelMediaMove) {
      pushToast('媒体迁移接口不可用，项目目录未变更', 'error');
      return null;
    }
    const originUid = activeWorkspaceUid;
    const originSampleMode = isSampleMode.value;

    return trackPhysicalFileOp(
      (async (): Promise<BatchRelocateResult | null> => {
        if (!(await flushPendingPersistence())) {
          pushToast('当前修改尚未保存，项目目录未变更', 'error');
          return null;
        }
        if (!(await validateProjectDirectory(projectId, newRootPath))) return null;
        if (isSampleMode.value !== originSampleMode || activeWorkspaceUid !== originUid ||
            getProject(projectId) !== proj || proj.rootPath !== oldRootPath) {
          pushToast('项目或工作区已变化，请重新选择目录', 'warn');
          return null;
        }
        const tracked = files.value
          .filter((f) => f.projectId === projectId)
          .map((f) => ({
            id: f.id,
            name: f.name,
            folder: f.folder,
            relativePath: f.relativePath,
            sizeBytes: f.sizeBytes,
            sha256Prefix: f.sha256Prefix,
            absolutePath: f.absolutePath,
          }));
        const result = await batchRelocateFn(newRootPath, tracked);
        if (isSampleMode.value !== originSampleMode || activeWorkspaceUid !== originUid) return null;
        if (!(await validateProjectDirectory(projectId, result.newRootPath))) return null;
        const liveProj = getProject(projectId);
        if (!liveProj || liveProj.rootPath !== oldRootPath) {
          pushToast('项目目录已变化，请重新选择目录', 'warn');
          return null;
        }
        let mediaMoveToken = '';
        try {
          if (prepareMediaMove) {
            try {
              const persistedVersion = getPersistedWorkspaceVersion();
              if (!persistedVersion || persistedVersion.workspaceUid !== originUid) {
                throw new Error('工作区在扫描时发生变化，请保存后重试');
              }
              const prepared = await prepareMediaMove({
                workspaceUid: originUid,
                expectedRevision: persistedVersion.revision,
                projectId,
                oldRootPath: oldRootPath || '',
                newRootPath: result.newRootPath,
              });
              mediaMoveToken = prepared.token;
            } catch (error) {
              const message = error instanceof Error ? error.message : '未知错误';
              pushToast(`媒体迁移准备失败，项目目录未变更：${message}`, 'error');
              return null;
            }
            if (isSampleMode.value !== originSampleMode || activeWorkspaceUid !== originUid ||
                getProject(projectId) !== liveProj || liveProj.rootPath !== oldRootPath) {
              pushToast('项目或工作区已变化，原媒体文件已保留，请重新选择目录', 'warn');
              return null;
            }
          }
          liveProj.rootPath = result.newRootPath;

          const matchedIds = new Set<string>();
          for (const m of result.matchedExact) {
            const f = files.value.find((x) => x.id === m.fileId);
            if (f) {
              f.folder = m.folder;
              f.relativePath = m.relativePath;
              f.absolutePath = m.absolutePath;
              f.name = m.name;
              f.size = m.size;
              f.sizeBytes = m.sizeBytes;
              f.mtimeMs = m.mtimeMs;
              f.updatedAt = m.updatedAt;
              f.sha256Prefix = m.sha256Prefix;
              f.status = 'ok';
              f.detectedCandidate = undefined;
              matchedIds.add(f.id);
            }
          }

          for (const u of result.unresolved) {
            const f = files.value.find((x) => x.id === u.fileId);
            if (f && !matchedIds.has(f.id)) {
              f.status = 'missing';
              f.detectedCandidate = u.candidates[0]?.absolutePath;
            }
          }

          pendingRelocation.value = result.unresolved.length > 0 ? { projectId, unresolved: result.unresolved } : null;
          if (result.truncated) {
            projectScanWarnings.value[projectId] = {
              truncated: true,
              reasons: result.truncationReasons,
              scannedAt: todayStr(),
            };
          } else {
            delete projectScanWarnings.value[projectId];
          }
          persist({ allowDuringTransition: true });
          if (!(await flushPendingPersistence())) {
            pushToast('项目新目录尚未保存成功，原媒体文件已保留', 'error');
            return null;
          }
          if (mediaMoveToken && finishMediaMove) {
            try {
              const completed = await finishMediaMove(mediaMoveToken);
              mediaMoveToken = '';
              if (completed.cleanupWarnings.length) {
                pushToast('项目目录已更新，部分旧媒体副本未能清理，原文件已保留', 'warn');
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : '未知错误';
              pushToast(`项目新目录已保存，但媒体迁移尚未完成，原文件已保留：${message}`, 'error');
              return null;
            }
          }
          void window.desktop?.watchProjectDir?.(liveProj.id, liveProj.rootPath);
          pushToast(
            `根目录已更新：自动匹配 ${result.matchedExact.length} 份文件，${result.unresolved.length} 份需人工确认${result.truncated ? `；扫描不完整：${result.truncationReasons.join('；')}` : ''}`,
            result.unresolved.length > 0 || result.truncated ? 'warn' : 'success'
          );
          return result;
        } finally {
          if (mediaMoveToken && cancelMediaMove) {
            try {
              await cancelMediaMove(mediaMoveToken);
            } catch (error) {
              const message = error instanceof Error ? error.message : '未知错误';
              pushToast(`媒体迁移未完成，请重试或重新打开工作区：${message}`, 'error');
            }
          }
        }
      })()
    );
  }

  function applyRelocationCandidate(
    fileId: string,
    cand: { relativePath: string; absolutePath: string; folder: string; name: string }
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const f = files.value.find((x) => x.id === fileId);
    if (!f) return;
    f.relativePath = cand.relativePath;
    f.absolutePath = cand.absolutePath;
    f.folder = cand.folder;
    f.name = cand.name;
    f.status = 'ok';
    f.detectedCandidate = undefined;
    if (pendingRelocation.value) {
      pendingRelocation.value.unresolved = pendingRelocation.value.unresolved.filter((u) => u.fileId !== fileId);
      if (pendingRelocation.value.unresolved.length === 0) pendingRelocation.value = null;
    }
    persist();
    pushToast(`已确认重新关联：${cand.name}（FileID ${f.id} 与事项引用不变）`, 'success');
  }

  function batchRelocateSubfolder(projectId: string, oldPrefix: string, newPrefix: string): number {
    if (!ensureWorkspaceWritable()) return 0;
    const proj = getProject(projectId);
    if (!proj) return 0;
    const cleanOld = oldPrefix.replace(/^\/+|\/+$/g, '');
    const cleanNew = newPrefix.replace(/^\/+|\/+$/g, '');
    if (!cleanOld || !cleanNew) return 0;
    let count = 0;
    const sep = proj.rootPath.includes('\\') ? '\\' : '/';
    for (const f of files.value) {
      if (f.projectId !== projectId) continue;
      const rel = f.relativePath || `${f.folder}/${f.name}`;
      if (rel === cleanOld || rel.startsWith(`${cleanOld}/`)) {
        const nextRel = cleanNew + rel.slice(cleanOld.length);
        f.relativePath = nextRel;
        f.folder = nextRel.includes('/') ? nextRel.split('/')[0] : '99-未归档';
        if (proj.rootPath) {
          f.absolutePath = `${proj.rootPath.replace(/[/\\]+$/, '')}${sep}${nextRel.split('/').join(sep)}`;
        }
        count += 1;
      }
    }
    if (count > 0) {
      persist();
      void syncProjectFilesFromDisk(projectId);
      pushToast(`已批量重映射子目录 ${cleanOld} → ${cleanNew}（共 ${count} 份文件）`, 'success');
    }
    return count;
  }

  async function persistFileMoveToOriginWorkspace(params: {
    originSampleMode: boolean;
    originWorkspaceUid: string;
    fileId: string;
    moved: { absolutePath: string; relativePath: string; folder: string; name: string };
  }): Promise<boolean> {
    if (!window.desktop?.loadWorkspace || !window.desktop?.saveWorkspace) {
      saveError.value = `文件已在磁盘移动至 ${params.moved.absolutePath}，但当前环境无法后台写入原工作区数据库索引。切回原工作区后请通过本地资料扫描同步。`;
      pushToast(saveError.value, 'error');
      return false;
    }
    try {
      const originLoaded = await window.desktop.loadWorkspace({
        sampleMode: params.originSampleMode,
        background: true,
      });
      if (!originLoaded?.data || typeof originLoaded.data !== 'object') {
        throw new Error('原工作区数据库为空或无法读取');
      }
      const originLoadedAny = originLoaded as typeof originLoaded & { workspaceUid?: unknown };
      const originLoadedRootUid =
        typeof originLoadedAny.workspaceUid === 'string' && originLoadedAny.workspaceUid.trim()
          ? originLoadedAny.workspaceUid.trim()
          : '';
      const originWs = JSON.parse(JSON.stringify(originLoaded.data)) as PersistedWorkspaceData & {
        revision?: number;
        workspaceUid?: string;
      };
      const loadedWsUid =
        typeof originWs.workspaceUid === 'string' && originWs.workspaceUid.trim()
          ? originWs.workspaceUid.trim()
          : originLoadedRootUid;
      if (loadedWsUid && params.originWorkspaceUid && loadedWsUid !== params.originWorkspaceUid) {
        saveError.value = `文件已在磁盘移动至 ${params.moved.absolutePath}，但原工作区已被导入替换或清空，未更新新库文件索引`;
        pushToast(saveError.value, 'warn');
        return false;
      }
      const baseSnap = JSON.parse(JSON.stringify(originWs)) as PersistedWorkspaceData;
      const baseRev = typeof originWs.revision === 'number' ? originWs.revision : undefined;
      const originFile = Array.isArray(originWs.files)
        ? originWs.files.find((x) => x.id === params.fileId)
        : undefined;
      if (!originFile) {
        saveError.value = `文件已在磁盘移动至 ${params.moved.absolutePath}，但原工作区中未找到文件记录 ${params.fileId}，切回后可通过本地资料扫描同步`;
        pushToast(saveError.value, 'warn');
        return false;
      }
      originFile.absolutePath = params.moved.absolutePath;
      originFile.relativePath = params.moved.relativePath;
      originFile.folder = params.moved.folder;
      originFile.name = params.moved.name;
      originFile.status = 'ok';

      const saveOpts: DesktopSaveOptions = {
        sampleMode: params.originSampleMode,
        background: true,
        baseRevision: baseRev,
        baseSnapshot: baseSnap,
        expectedWorkspaceUid: params.originWorkspaceUid,
      };
      const saveRes = await window.desktop.saveWorkspace(originWs, saveOpts);
      const saveResRaw: unknown = saveRes;
      const saveResObj =
        saveResRaw && typeof saveResRaw === 'object'
          ? (saveResRaw as { ok?: boolean; error?: string })
           : null;
      if (
        saveResRaw === false ||
        saveResRaw === null ||
        saveResRaw === undefined ||
        (saveResObj && 'ok' in saveResObj && saveResObj.ok === false)
      ) {
        const errDetail =
          saveResObj && typeof saveResObj.error === 'string' && saveResObj.error
            ? saveResObj.error
            : '后台保存返回失败';
        throw new Error(errDetail);
      }
      pushToast(`已在磁盘移动/重命名并后台同步更新原工作区索引：${params.moved.name}`, 'success');
      return true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : '未知错误';
      saveError.value = `文件已在磁盘移动至 ${params.moved.absolutePath}，但后台写入原工作区索引失败：${detail}`;
      pushToast(saveError.value, 'error');
      return false;
    }
  }

  async function moveOrRenameFile(fileId: string, newFolder: string, newName: string): Promise<boolean> {
    if (!ensureWorkspaceWritable()) return false;
    const f = files.value.find((x) => x.id === fileId);
    if (!f || !newName.trim()) return false;
    const proj = getProject(f.projectId);
    const cleanName = newName.trim();
    const moveDiskFileFn = window.desktop?.moveDiskFile;
    if (f.absolutePath && proj?.rootPath && moveDiskFileFn) {
      const srcAbsPath = f.absolutePath;
      const projRootPath = proj.rootPath;
      const originUid = activeWorkspaceUid;
      const originSampleMode = isSampleMode.value;
      const sep = projRootPath.includes('\\') ? '\\' : '/';
      const base = projRootPath.replace(/[/\\]+$/, '');
      const destAbs = newFolder
        ? `${base}${sep}${newFolder}${sep}${cleanName}`
        : `${base}${sep}${cleanName}`;
      return trackPhysicalFileOp(
        (async (): Promise<boolean> => {
          try {
            const res = await moveDiskFileFn(srcAbsPath, destAbs, projRootPath);
            if (isSampleMode.value === originSampleMode && activeWorkspaceUid === originUid) {
              const liveFile = files.value.find((x) => x.id === fileId) ?? f;
              liveFile.absolutePath = res.absolutePath;
              liveFile.relativePath = res.relativePath;
              liveFile.folder = res.folder;
              liveFile.name = res.name;
              liveFile.status = 'ok';
              persist({ allowDuringTransition: true });
              pushToast(`已在磁盘移动/重命名并同步更新关联：${res.name}`, 'success');
              return true;
            }
            return await persistFileMoveToOriginWorkspace({
              originSampleMode,
              originWorkspaceUid: originUid,
              fileId,
              moved: res,
            });
          } catch (err) {
            pushToast(err instanceof Error ? err.message : '移动文件失败', 'error');
            return false;
          }
        })()
      );
    }
    f.folder = newFolder || f.folder;
    f.name = cleanName;
    f.relativePath = `${f.folder}/${cleanName}`;
    persist();
    pushToast(`已更新文件记录名称：${cleanName}`, 'info');
    return true;
  }

  function toggleWorkItemFileLink(itemId: string, fileId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    const f = files.value.find((x) => x.id === fileId);
    if (!item || !f) return;
    if (!Array.isArray(item.fileIds)) item.fileIds = [];
    if (!Array.isArray(f.linkedItems)) f.linkedItems = [];
    const isLinked = item.fileIds.includes(fileId) || f.linkedItems.includes(itemId);
    if (isLinked) {
      item.fileIds = item.fileIds.filter((id) => id !== fileId);
      f.linkedItems = f.linkedItems.filter((id) => id !== itemId);
      persist();
      pushToast(`已解除 ${itemId} 与文件「${f.name}」的关联`, 'info');
    } else {
      if (!item.fileIds.includes(fileId)) item.fileIds.push(fileId);
      if (!f.linkedItems.includes(itemId)) f.linkedItems.push(itemId);
      persist();
      pushToast(`已将文件「${f.name}」关联至 ${itemId}`, 'success');
    }
  }

  function unlinkFileRefInternal(
    fileId: string,
    options?: { allowDuringTransition?: boolean; silent?: boolean }
  ): boolean {
    const f = files.value.find((x) => x.id === fileId);
    if (!f) return false;
    files.value = files.value.filter((x) => x.id !== fileId);
    for (const w of workItems.value) {
      w.fileIds = w.fileIds.filter((id) => id !== fileId);
    }
    for (const ms of milestones.value) {
      if (Array.isArray(ms.fileIds) && ms.fileIds.includes(fileId)) {
        ms.fileIds = ms.fileIds.filter((id) => id !== fileId);
      }
    }
    if (inspector.value?.type === 'file' && inspector.value.id === fileId) {
      inspector.value = null;
    }
    persist({ allowDuringTransition: options?.allowDuringTransition });
    if (!options?.silent) {
      pushToast(`已移除关联「${f.name}」（硬盘原始文件未删除）`, 'info');
    }
    return true;
  }

  function unlinkFileRef(fileId: string): void {
    if (!ensureWorkspaceWritable()) return;
    unlinkFileRefInternal(fileId);
  }

  async function trashFileAndUnlink(fileId: string): Promise<void> {
    if (!ensureWorkspaceWritable()) return;
    const f = files.value.find((x) => x.id === fileId);
    if (!f) return;
    const originUid = activeWorkspaceUid;
    const originSampleMode = isSampleMode.value;
    const targetAbsPath = f.absolutePath;
    const targetName = f.name;
    const trashFn = window.desktop?.trashDiskFile;
    await trackPhysicalFileOp(
      (async (): Promise<void> => {
        if (targetAbsPath && trashFn) {
          try {
            await trashFn(targetAbsPath);
          } catch (err) {
            pushToast(err instanceof Error ? err.message : '移至系统回收站失败', 'error');
            return;
          }
        }
        if (isSampleMode.value !== originSampleMode || activeWorkspaceUid !== originUid) return;
        unlinkFileRefInternal(fileId, { allowDuringTransition: true, silent: true });
        pushToast(`已将「${targetName}」移至系统回收站并清除关联`, 'warn');
      })()
    );
  }

  async function syncProjectFilesFromDisk(projectId: string): Promise<{
    ok: boolean;
    added: number;
    missing: number;
    scanError?: string;
    truncated?: boolean;
    truncationReasons?: string[];
  }> {
    if (!ensureWorkspaceWritable()) return { ok: false, added: 0, missing: 0 };
    const proj = getProject(projectId);
    if (!proj || !proj.rootPath || !window.desktop) return { ok: true, added: 0, missing: 0 };
    const originUid = activeWorkspaceUid;
    let added = 0;
    let scanError: string | undefined;
    let truncated = false;
    let truncationReasons: string[] = [];

    try {
      let scannedFiles: ScannedDiskFile[];
      if (window.desktop.scanDirectoryWithStats) {
        const scanRes = await window.desktop.scanDirectoryWithStats(proj.rootPath);
        scannedFiles = scanRes.files;
        truncated = scanRes.truncated;
        truncationReasons = scanRes.reasons;
      } else {
        scannedFiles = await window.desktop.scanDirectory(proj.rootPath);
      }
      if (workspaceTransitionLabel.value || activeWorkspaceUid !== originUid) {
        return { ok: false, added: 0, missing: 0 };
      }
      added = mergeScannedDiskFiles(projectId, scannedFiles);
      if (truncated) {
        projectScanWarnings.value[projectId] = {
          truncated: true,
          reasons: truncationReasons,
          scannedAt: todayStr(),
        };
      } else {
        delete projectScanWarnings.value[projectId];
      }
    } catch (err) {
      if (workspaceTransitionLabel.value || activeWorkspaceUid !== originUid) {
        return { ok: false, added: 0, missing: 0 };
      }
      scanError = err instanceof Error ? err.message : '扫描本地目录失败，请确认目录存在且可读';
      projectScanWarnings.value[projectId] = {
        scanError,
        reasons: [scanError],
        scannedAt: todayStr(),
      };
    }

    const existingWithPaths = files.value.filter((f) => f.projectId === projectId && f.absolutePath);
    let missing = 0;
    if (existingWithPaths.length > 0 && window.desktop.checkPathsExist) {
      const checks = await window.desktop.checkPathsExist(existingWithPaths.map((f) => f.absolutePath as string));
      if (workspaceTransitionLabel.value || activeWorkspaceUid !== originUid) {
        return { ok: false, added: 0, missing: 0 };
      }
      for (const f of existingWithPaths) {
        const exists = checks[f.absolutePath as string];
        if (exists === false) {
          f.status = 'missing';
          missing += 1;
        } else if (exists === true) {
          f.status = 'ok';
        }
      }
      persist();
    }
    return {
      ok: !scanError,
      added,
      missing,
      ...(scanError ? { scanError } : {}),
      ...(truncated ? { truncated, truncationReasons } : {}),
    };
  }

  function togglePinProject(projectId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const proj = getProject(projectId);
    if (!proj) return;
    proj.pinned = !proj.pinned;
    persist();
    pushToast(proj.pinned ? `已固定「${proj.name}」到左侧聚焦` : `已取消聚焦「${proj.name}」`, 'info');
  }

  function togglePinWorkItem(itemId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((entry) => entry.id === itemId);
    if (!item) return;
    item.pinned = !item.pinned;
    persist();
  }

  async function prepareWorkItemDeletion(itemId: string): Promise<{
    itemId: string; title: string; sampleMode: boolean; workspaceUid: string; revision: number;
    childCount: number; descendantCount: number; itemWorklogCount: number; subtreeWorklogCount: number;
    fileCount: number; meetingCandidateCount: number; riskCount: number;
  } | null> {
    if (!ensureWorkspaceWritable()) return null;
    const originUid = activeWorkspaceUid;
    const originMode = isSampleMode.value;
    if (!window.desktop?.deleteWorkItem) {
      pushToast('删除需求或任务需要在桌面应用中执行，以确保工作区事务安全', 'warn');
      return null;
    }
    const snapshotDrifted =
      Boolean(lastSyncedSnapshot) && JSON.stringify(serializeWorkspace()) !== JSON.stringify(lastSyncedSnapshot);
    if (snapshotDrifted && localMutationSeq === lastSyncedMutationSeq) pendingResave = true;
    if (!(await flushPendingPersistence()) || workspaceReadBlocked.value || workspaceTransitionLabel.value ||
        activeWorkspaceUid !== originUid || isSampleMode.value !== originMode) {
      pushToast('当前修改尚未保存，无法准备删除', 'error');
      return null;
    }
    const item = workItems.value.find((entry) => entry.id === itemId);
    if (!item || !activeWorkspaceUid || typeof lastSyncedRevision !== 'number') {
      pushToast('事项不存在或无法确认数据库版本，请先重新读取', 'warn');
      return null;
    }
    const descendants = new Set<string>();
    const queue = [itemId];
    while (queue.length) {
      const parent = queue.shift()!;
      for (const child of workItems.value) {
        if (child.parentId !== parent) continue;
        if (child.id === itemId || descendants.has(child.id)) {
          pushToast('事项层级存在循环，已阻止删除', 'error');
          return null;
        }
        descendants.add(child.id);
        queue.push(child.id);
      }
    }
    const subtree = new Set([itemId, ...descendants]);
    return {
      itemId, title: item.title, sampleMode: isSampleMode.value, workspaceUid: activeWorkspaceUid,
      revision: lastSyncedRevision,
      childCount: workItems.value.filter((entry) => entry.parentId === itemId).length,
      descendantCount: descendants.size,
      itemWorklogCount: worklogs.value.filter((entry) => entry.itemId === itemId).length,
      subtreeWorklogCount: worklogs.value.filter((entry) => subtree.has(entry.itemId)).length,
      fileCount: files.value.filter((entry) => (entry.linkedItems ?? []).some((id) => subtree.has(id))).length,
      meetingCandidateCount: meetings.value.flatMap((entry) => entry.candidates ?? []).filter((entry) => subtree.has(entry.targetItemId)).length,
      riskCount: risks.value.filter((entry) => entry.linkedItemId && subtree.has(entry.linkedItemId)).length,
    };
  }

  async function deleteWorkItem(
    preview: NonNullable<Awaited<ReturnType<typeof prepareWorkItemDeletion>>>,
    options: { deleteChildren: boolean; deleteWorklogs: boolean }
  ): Promise<boolean> {
    if (!window.desktop?.deleteWorkItem) return false;
    return await runWorkspaceTransition('删除需求或任务', async () => {
      if (activeWorkspaceUid !== preview.workspaceUid || isSampleMode.value !== preview.sampleMode ||
          lastSyncedRevision !== preview.revision) {
        pushToast('工作区在确认后已变化，请重新打开删除确认', 'warn');
        return false;
      }
      let committed = false;
      try {
        const result = await window.desktop!.deleteWorkItem({
          sampleMode: preview.sampleMode, itemId: preview.itemId, expectedWorkspaceUid: preview.workspaceUid,
          expectedRevision: preview.revision, deleteChildren: options.deleteChildren, deleteWorklogs: options.deleteWorklogs,
        });
        committed = true;
        if (result.workspaceUid !== preview.workspaceUid || result.revision !== preview.revision + 1 || !result.data || typeof result.data !== 'object') {
          throw new Error('删除结果的工作区快照无效');
        }
        applyWorkspaceData(result.data as Partial<PersistedWorkspaceData>);
        lastSyncedRevision = result.revision;
        lastSyncedSnapshot = serializeWorkspace();
        lastSyncedMutationSeq = localMutationSeq;
        if (inspector.value?.type === 'item' && result.deletedItemIds.includes(inspector.value.id)) inspector.value = null;
        for (const id of result.deletedItemIds) {
          clearFormDraft(`item-progress:${id}`);
          clearFormDraft(`item-recurring-editor:${id}`);
          clearFormDraft(`item-draft-recovery:${id}`);
        }
        pushToast(`已删除「${preview.title}」，本地原文件已保留`, 'success');
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '未知错误';
        if (committed) {
          // The disk commit succeeded; never report it as rolled back or allow
          // the old in-memory snapshot to be written over the deletion.
          workspaceReadBlocked.value = true;
          lastSyncedSnapshot = null;
          lastSyncedMutationSeq = localMutationSeq;
          saveError.value = `删除已写入数据库，但界面刷新失败：${msg}。请重试读取。`;
          pushToast(saveError.value, 'error');
        } else {
          pushToast(`删除未执行：${msg}`, 'error');
        }
        return false;
      }
    }, false);
  }

  function validRecurringRule(rule: RecurringTaskRule): boolean {
    return Boolean(rule && (rule.frequency === 'weekly' || rule.frequency === 'monthly') &&
      isValidCalendarDate(rule.startDate) && (!rule.until || isValidCalendarDate(rule.until)) &&
      (rule.showOnCalendar === undefined || typeof rule.showOnCalendar === 'boolean'));
  }

  /** Existing completion/worklog references preserve the identity of an old occurrence after a rule change. */
  function isKnownRecurringOccurrence(item: WorkItem, occurrenceDate: string): boolean {
    if (!item.recurrence || !isValidCalendarDate(occurrenceDate)) return false;
    return getRecurringTaskOccurrences(item.recurrence, occurrenceDate, occurrenceDate).length > 0 ||
      (item.recurringCompletions ?? []).some((entry) => entry.occurrenceDate === occurrenceDate) ||
      worklogs.value.some((entry) => entry.itemId === item.id && entry.recurringOccurrenceDate === occurrenceDate);
  }

  function createRecurringTask(input: {
    title: string;
    projectId?: string;
    ownerId?: string;
    frequency: 'weekly' | 'monthly';
    startDate: string;
    until?: string;
    showOnCalendar?: boolean;
  }): WorkItem | null {
    if (!ensureWorkspaceWritable()) return null;
    const rule: RecurringTaskRule = {
      frequency: input.frequency,
      startDate: input.startDate,
      ...(input.until ? { until: input.until } : {}),
      ...(input.showOnCalendar !== undefined ? { showOnCalendar: input.showOnCalendar } : {}),
    };
    if (!validRecurringRule(rule) || (rule.until && rule.until < rule.startDate)) {
      pushToast('请填写有效的周期开始日期和结束日期', 'warn');
      return null;
    }
    const item = createWorkItem({
      title: input.title,
      type: '任务',
      projectId: input.projectId ?? '',
      ownerId: input.ownerId,
      openInInspector: false,
    });
    if (!item) return null;
    // Work with the reactive store instance; createWorkItem schedules its save asynchronously.
    const storedItem = workItems.value.find((entry) => entry.id === item.id)!;
    storedItem.recurrence = rule;
    storedItem.recurringCompletions = [];
    storedItem.pinned = false;
    persist();
    return storedItem;
  }

  function updateRecurringTask(itemId: string, patch: Partial<RecurringTaskRule>): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const item = workItems.value.find((entry) => entry.id === itemId);
    if (!item?.recurrence) return false;
    const next: RecurringTaskRule = { ...item.recurrence, ...patch };
    if (!next.until) delete next.until;
    if (!validRecurringRule(next)) {
      pushToast('请填写有效的周期规则和日期', 'warn');
      return false;
    }
    // An end before start represents stopping a series that has not started yet.
    item.recurrence = next;
    persist();
    return true;
  }

  function recordRecurringCompletion(itemId: string, occurrenceDate: string, completedAt?: string, note?: string): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const item = workItems.value.find((entry) => entry.id === itemId);
    if (!item || !isKnownRecurringOccurrence(item, occurrenceDate)) {
      pushToast('所选周期日期无效', 'warn');
      return false;
    }
    const actual = completedAt?.trim() || new Date().toISOString();
    const timePart = /^(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/;
    if (!isValidCalendarDate(actual.slice(0, 10)) || !timePart.test(actual.slice(10)) || !Number.isFinite(Date.parse(actual))) {
      pushToast('请填写有效的实际完成时间', 'warn');
      return false;
    }
    if (!Array.isArray(item.recurringCompletions)) item.recurringCompletions = [];
    const existing = item.recurringCompletions.find((entry) => entry.occurrenceDate === occurrenceDate);
    if (existing) {
      existing.completedAt = actual;
      if (note !== undefined) {
        if (note.trim()) existing.note = note.trim();
        else delete existing.note;
      }
    } else {
      item.recurringCompletions.push({
        id: `RC-${occurrenceDate}`,
        occurrenceDate,
        completedAt: actual,
        ...(note?.trim() ? { note: note.trim() } : {}),
      });
    }
    persist();
    return true;
  }

  function createWorkItem(input: {
    title: string;
    type?: CanonicalWorkItemType;
    projectId?: string | null;
    relatedProjectIds?: string[];
    parentId?: string | null;
    attributionMode?: WorkAttributionMode;
    contractId?: string;
    contractModuleId?: string;
    contractScope?: ContractScope;
    ownerId?: string;
    dueDate?: string;
    startDate?: string;
    endDate?: string;
    summary?: string;
    riskFlag?: boolean;
    riskNote?: string;
    boundFolderPath?: string;
    sources?: Array<Omit<SourceRef, 'id'>>;
    status?: WorkItemStatus;
    priority?: PriorityLevel;
    openInInspector?: boolean;
    skipItemBodyMentions?: boolean;
  }): WorkItem | null {
    if (!ensureWorkspaceWritable()) return null;
    const rawTitle = input.title.trim();
    if (!rawTitle) return null;
    if ((input.dueDate && !isValidCalendarDate(input.dueDate)) ||
        Boolean(input.startDate) !== Boolean(input.endDate) ||
        (input.startDate && input.endDate && (!isValidCalendarDate(input.startDate) || !isValidCalendarDate(input.endDate) || input.startDate > input.endDate))) {
      pushToast('请填写有效的截止日期和完整、顺序正确的排期', 'warn');
      return null;
    }
    const cleanTitle = splitMentionText(rawTitle, people.value).map((part) => part.display || part.text).join('');
    const today = todayStr();
    const newId = allocateId('WI', workItems.value.map((w) => w.id));

    if (input.parentId) {
      const check = canSetWorkItemParent(workItems.value, newId, input.parentId);
      if (!check.ok) {
        pushToast(check.reason || '无法挂载到所选上级需求', 'warn');
        return null;
      }
    }

    const parentItem = input.parentId ? workItems.value.find((w) => w.id === input.parentId) : undefined;
    const itemById = new Map<string, WorkItem>(workItems.value.map((w) => [w.id, w]));
    const parentAttr = parentItem ? resolveItemAttribution(parentItem, itemById, contracts.value) : null;

    const requestedModuleId = (input.contractModuleId ?? '').trim();
    const requestedContractId = (input.contractId ?? '').trim();
    let resolvedAttributionMode: WorkAttributionMode | undefined;
    let resolvedContractId = '';
    let resolvedModuleId = '';
    let modLookup: { contract: Contract | null; module: ContractModule | null; moduleAncestors: ContractModule[] } = {
      contract: null,
      module: null,
      moduleAncestors: [],
    };

    if (input.attributionMode === 'unassigned') {
      resolvedAttributionMode = 'unassigned';
      resolvedContractId = '';
      resolvedModuleId = '';
    } else if (requestedModuleId || requestedContractId) {
      resolvedAttributionMode = 'custom';
      modLookup = findContractAndModule(
        contracts.value,
        requestedContractId || parentAttr?.contractId,
        requestedModuleId
      );
      resolvedContractId = requestedContractId || modLookup.contract?.id || '';
      resolvedModuleId = modLookup.module?.id ?? requestedModuleId;
    } else if (input.parentId) {
      resolvedAttributionMode = 'inherit';
      resolvedContractId = '';
      resolvedModuleId = '';
    } else {
      resolvedAttributionMode = input.attributionMode;
    }

    const targetProjId =
      input.projectId === null || input.projectId === undefined
        ? (parentItem?.projectId || modLookup.contract?.projectId || activeProjects.value[0]?.id || '')
        : (input.projectId || parentItem?.projectId || modLookup.contract?.projectId || '');

    const canonicalType: CanonicalWorkItemType = input.type === '需求' ? '需求' : '任务';
    const cleanDueDate = input.dueDate ? input.dueDate.trim() : '';
    const normalizedRelatedProjectIds = Array.from(
      new Set((input.relatedProjectIds ?? []).filter((pid) => Boolean(pid) && pid !== targetProjId))
    );
    const actId = createActivityId();

    const item: WorkItem = {
      id: newId,
      projectId: targetProjId,
      relatedProjectIds: normalizedRelatedProjectIds,
      type: canonicalType,
      parentId: input.parentId ?? null,
      title: cleanTitle,
      ...(cleanTitle !== rawTitle ? { titleMentionText: rawTitle } : {}),
      status: input.status ?? '未开始',
      priority: input.priority ?? '中',
      ownerId: input.ownerId || 'U-ME',
      participantIds: [],
      assignments: [],
      raisedAt: today,
      raisedPrecision: 'day',
      dueDate: cleanDueDate,
      ...(input.startDate ? { startDate: input.startDate } : {}),
      ...(input.endDate ? { endDate: input.endDate } : {}),
      plannedAt: cleanDueDate,
      lastMovedAt: today,
      nextFollowUpAt: '',
      ...(resolvedAttributionMode ? { attributionMode: resolvedAttributionMode } : {}),
      contractId: resolvedContractId,
      contractModuleId: resolvedModuleId,
      ...(input.contractScope === 'in' || input.contractScope === 'out'
        ? { contractScope: input.contractScope }
        : {}),
      contractRef: null,
      riskFlag: Boolean(input.riskFlag),
      ...(input.riskNote?.trim() ? { riskNote: input.riskNote.trim() } : {}),
      ...(input.boundFolderPath?.trim() ? { boundFolderPath: input.boundFolderPath.trim() } : {}),
      summary: input.summary ?? '',
      sources:
        input.sources && input.sources.length > 0
          ? input.sources.map((source) => ({ ...source, id: createChildId('SRC') }))
          : [{ id: createChildId('SRC'), type: '手工记录', refId: '', label: `台账新建 · ${today}`, quote: rawTitle }],
      actions: [],
      activities: [
        {
          id: actId,
          date: today,
          actor: getPerson('U-ME').name,
          kind: 'created',
          text: `新建${canonicalType}。`,
        },
      ],
      fileIds: [],
    };

    itemById.set(item.id, item);
    item.expectedFolderPath = computeExpectedWorkItemRelativeDir(item, itemById, contracts.value);
    workItems.value.unshift(item);

    if (!input.skipItemBodyMentions) {
      syncMentionsForSource({
        text: [rawTitle, item.summary].filter(Boolean).join('\n'),
        projectId: item.projectId,
        sourceKind: 'item_body',
        sourceRefId: item.id,
        dueDate: item.dueDate ?? '',
        targetItemId: item.id,
      });
    }

    persist();
    if (input.openInInspector !== false) {
      openInspector('item', newId);
    }
    pushToast(`已创建${canonicalType} ${newId}`, 'success');
    return item;
  }

  function quickCreateWorkItem(
    title: string,
    type: WorkItemType,
    projectId: string | null,
    ownerId = 'U-ME',
    extra?: {
      parentId?: string | null;
      attributionMode?: WorkAttributionMode;
      contractId?: string;
      contractModuleId?: string;
      contractScope?: ContractScope;
      dueDate?: string;
      summary?: string;
      riskFlag?: boolean;
      riskNote?: string;
    }
  ): WorkItem {
    if (!ensureWorkspaceWritable()) return null as unknown as WorkItem;
    const created = createWorkItem({
      title: title.trim() || '未命名事项',
      type,
      projectId,
      ownerId,
      parentId: extra?.parentId,
      attributionMode: extra?.attributionMode,
      contractId: extra?.contractId,
      contractModuleId: extra?.contractModuleId,
      contractScope: extra?.contractScope,
      dueDate: extra?.dueDate,
      summary:
        extra?.summary ?? '通过快速录入建立，可随时补充参与人、分工、来源与合同依据。',
      riskFlag: extra?.riskFlag,
      riskNote: extra?.riskNote,
    });
    return created as WorkItem;
  }

  function setWorkItemParent(itemId: string, parentId: string | null): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return false;
    const check = canSetWorkItemParent(workItems.value, itemId, parentId);
    if (!check.ok) {
      pushToast(check.reason || '无法变更上级需求', 'warn');
      return false;
    }
    pinMaterializedWorkItemDirs();
    item.parentId = parentId ?? null;
    const itemById = new Map<string, WorkItem>(workItems.value.map((w) => [w.id, w]));
    item.expectedFolderPath = computeExpectedWorkItemRelativeDir(item, itemById, contracts.value);
    markNonWorklogMove(item, todayStr());
    persist();
    pushToast(parentId ? `已将 ${item.id} 挂载至上级需求 ${parentId}` : `已将 ${item.id} 设为顶层事项`, 'success');
    return true;
  }

  function convertWorkItemType(itemId: string, targetType: CanonicalWorkItemType): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return false;
    if (item.recurrence && targetType !== '任务') return false;
    if (item.type === targetType) return true;
    if (targetType === '任务') {
      const children = getDirectChildItems(workItems.value, itemId);
      if (children.length > 0) {
        pushToast('该需求包含下级子需求或任务，请先移走或处理下级后再转为任务', 'warn');
        return false;
      }
    }
    item.type = targetType;
    markNonWorklogMove(item, todayStr());
    persist();
    pushToast(`已将 ${item.id} 转换为「${targetType}」（历史推进、附件与工时完整保留）`, 'success');
    return true;
  }

  function getWorkItemExpectedDir(itemId: string): string {
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return '';
    const itemById = new Map<string, WorkItem>(workItems.value.map((w) => [w.id, w]));
    return computeExpectedWorkItemRelativeDir(item, itemById, contracts.value);
  }

  function isLocalAbsolutePath(p: string | undefined | null): boolean {
    const s = String(p ?? '').trim();
    if (!s) return false;
    return s.startsWith('/') || /^[A-Za-z]:[/\\]/.test(s) || s.startsWith('\\\\') || s.startsWith('//');
  }

  function bindWorkItemFolder(itemId: string, folderPath: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return;
    const clean = normalizeBoundFolderPath(folderPath);
    item.boundFolderPath = clean || undefined;
    const itemById = new Map<string, WorkItem>(workItems.value.map((w) => [w.id, w]));
    item.expectedFolderPath = computeExpectedWorkItemRelativeDir(item, itemById, contracts.value);
    persist();
    pushToast(clean ? `已绑定事项目录：${clean}` : '已清除手动绑定，恢复按规则计算默认目录', 'success');
  }

  function trackInFlightMaterializingDir(
    workspaceUid: string,
    itemId: string,
    dir: string,
    rootPath: string
  ): () => void {
    const key = inFlightDirKey(workspaceUid, itemId);
    const prev = inFlightMaterializingDirs.get(key);
    inFlightMaterializingDirs.set(key, {
      dir: prev?.dir || dir,
      rootPath: prev?.rootPath ?? rootPath,
      count: (prev?.count ?? 0) + 1,
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = inFlightMaterializingDirs.get(key);
      if (!cur) return;
      if (cur.count <= 1) inFlightMaterializingDirs.delete(key);
      else inFlightMaterializingDirs.set(key, { ...cur, count: cur.count - 1 });
    };
  }

  async function persistAttachmentToOriginWorkspace(params: {
    originSampleMode: boolean;
    originWorkspaceUid: string;
    originProjectId: string;
    itemId: string;
    relDir: string;
    effectivePhysicalDir: string;
    materializesIntoWorkDir: boolean;
    savedAbsPath: string;
    buildFileRef: (fileId: string, targetProjectId: string, targetPinnedDir: string) => LocalFileRef;
  }): Promise<void> {
    if (!window.desktop?.loadWorkspace || !window.desktop?.saveWorkspace) {
      saveError.value = `附件已保存至磁盘（${params.savedAbsPath}），但当前环境无法后台写入原工作区数据库索引。切回原工作区后可通过本地资料扫描恢复。`;
      pushToast(saveError.value, 'error');
      return;
    }
    try {
      const originLoaded = await window.desktop.loadWorkspace({
        sampleMode: params.originSampleMode,
        background: true,
      });
      if (!originLoaded?.data || typeof originLoaded.data !== 'object') {
        throw new Error('原工作区数据库为空或无法读取');
      }
      const originLoadedAny = originLoaded as typeof originLoaded & { workspaceUid?: unknown };
      const originLoadedRootUid =
        typeof originLoadedAny.workspaceUid === 'string' && originLoadedAny.workspaceUid.trim()
          ? originLoadedAny.workspaceUid.trim()
          : '';
      const originWs = JSON.parse(JSON.stringify(originLoaded.data)) as PersistedWorkspaceData & {
        revision?: number;
        workspaceUid?: string;
      };
      const loadedWsUid =
        typeof originWs.workspaceUid === 'string' && originWs.workspaceUid.trim()
          ? originWs.workspaceUid.trim()
          : originLoadedRootUid;

      if (loadedWsUid && params.originWorkspaceUid && loadedWsUid !== params.originWorkspaceUid) {
        pushToast(
          `附件已落盘至 ${params.savedAbsPath}，但原工作区在落盘期间已被导入替换或清空，未挂载至新库同名事项`,
          'warn'
        );
        return;
      }

      const baseSnap = JSON.parse(JSON.stringify(originWs)) as PersistedWorkspaceData;
      const baseRev = typeof originWs.revision === 'number' ? originWs.revision : undefined;

      if (!Array.isArray(originWs.files)) originWs.files = [];
      if (!Array.isArray(originWs.workItems)) originWs.workItems = [];
      const originItem = originWs.workItems.find((w) => w.id === params.itemId);
      if (!originItem) {
        pushToast(
          `附件已落盘至 ${params.savedAbsPath}，但原工作区中未找到目标事项 ${params.itemId}，切回后可通过本地资料扫描恢复`,
          'warn'
        );
        return;
      }

      const originMovedProject = originItem.projectId !== params.originProjectId;
      const existingBound = originItem.boundFolderPath
        ? normalizeBoundFolderPath(originItem.boundFolderPath)
        : '';
      const targetPinnedDir = existingBound
        ? originMovedProject &&
          !isLocalAbsolutePath(existingBound) &&
          isLocalAbsolutePath(params.effectivePhysicalDir)
          ? params.effectivePhysicalDir
          : existingBound
        : originMovedProject && isLocalAbsolutePath(params.effectivePhysicalDir)
          ? params.effectivePhysicalDir
          : normalizeBoundFolderPath(params.relDir);

      if (!originWs.idSequences || typeof originWs.idSequences !== 'object') {
        originWs.idSequences = {};
      }
      const fileId = allocateIdForSequenceMap(
        'F',
        originWs.files.map((f) => f.id),
        originWs.idSequences
      );
      const refItem = params.buildFileRef(fileId, originItem.projectId, targetPinnedDir);
      originWs.files.unshift(refItem);
      if (!Array.isArray(originItem.fileIds)) originItem.fileIds = [];
      if (!originItem.fileIds.includes(refItem.id)) originItem.fileIds.push(refItem.id);
      if (
        params.materializesIntoWorkDir &&
        (!originItem.boundFolderPath ||
          (originMovedProject &&
            !isLocalAbsolutePath(originItem.boundFolderPath) &&
            isLocalAbsolutePath(params.effectivePhysicalDir)))
      ) {
        originItem.boundFolderPath =
          originMovedProject && isLocalAbsolutePath(params.effectivePhysicalDir)
            ? params.effectivePhysicalDir
            : targetPinnedDir;
        originItem.expectedFolderPath = originItem.boundFolderPath;
      }

      const saveOpts: DesktopSaveOptions = {
        sampleMode: params.originSampleMode,
        background: true,
        baseRevision: baseRev,
        baseSnapshot: baseSnap,
        expectedWorkspaceUid: params.originWorkspaceUid,
      };
      const saveRes = await window.desktop.saveWorkspace(originWs, saveOpts);
      const saveResRaw: unknown = saveRes;
      const saveResObj =
        saveResRaw && typeof saveResRaw === 'object'
          ? (saveResRaw as { ok?: boolean; error?: string })
          : null;
      if (
        saveResRaw === false ||
        saveResRaw === null ||
        saveResRaw === undefined ||
        (saveResObj && 'ok' in saveResObj && saveResObj.ok === false)
      ) {
        const errDetail =
          saveResObj && typeof saveResObj.error === 'string' && saveResObj.error
            ? saveResObj.error
            : '后台保存返回失败';
        throw new Error(errDetail);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : '未知错误';
      saveError.value = `附件已保存至磁盘（${params.savedAbsPath}），但后台写入原工作区数据库索引失败：${detail}。切回原工作区后可通过本地资料扫描恢复。`;
      pushToast(saveError.value, 'error');
    }
  }

  async function pasteScreenshotToWorkItem(
    itemId: string,
    dataUrl: string,
    suggestedName?: string
  ): Promise<LocalFileRef | null> {
    if (!ensureWorkspaceWritable()) return null;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item || !dataUrl) return null;
    const proj = getProject(item.projectId);
    const hasValidRoot = Boolean(proj?.rootPath && proj.rootPath.trim());
    const normalizedBound = item.boundFolderPath ? normalizeBoundFolderPath(item.boundFolderPath) : '';
    const hasAbsoluteBoundDir = isLocalAbsolutePath(normalizedBound);
    const hasTargetLocation = hasValidRoot || hasAbsoluteBoundDir;

    const desktopAny = (typeof window !== 'undefined' ? window.desktop : undefined) as
      | (Window['desktop'] & {
          savePastedImage?: (
            rootPath: string,
            relDir: string,
            dataUrl: string,
            fileName: string
          ) => Promise<{
            absolutePath?: string;
            relativePath?: string;
            folder?: string;
            name?: string;
            size?: string;
            sizeBytes?: number;
            mtimeMs?: number;
            updatedAt?: string;
            sha256Prefix?: string;
          }>;
        })
      | undefined;

    if (!hasTargetLocation || typeof desktopAny?.savePastedImage !== 'function') {
      pushToast('请先为所属项目绑定本地根目录（或为当前事项绑定本地文件夹），截图将保存至本地文件夹而不写入数据库', 'warn');
      return null;
    }

    const originWorkspaceUid = activeWorkspaceUid;
    const originSampleMode = isSampleMode.value;
    const originRootPath = proj?.rootPath?.trim() || '';
    const originProjectId = item.projectId;
    const relDir = getWorkItemExpectedDir(itemId) || `04 工作记录/未关联合同模块的工作/${item.id}`;
    const effectivePhysicalDir = isLocalAbsolutePath(relDir)
      ? normalizeBoundFolderPath(relDir)
      : originRootPath
        ? normalizeBoundFolderPath(`${normalizeBoundFolderPath(originRootPath)}/${normalizeBoundFolderPath(relDir)}`)
        : normalizeBoundFolderPath(relDir);
    const rawName = (suggestedName?.trim() || `截图_${Date.now()}.png`).replace(/[<>:"/\\|?*]/g, '_');
    const ext = rawName.split('.').pop()?.toLowerCase() || 'png';

    const savePastedImageFn = desktopAny.savePastedImage;
    return (async (): Promise<LocalFileRef | null> => {
        let saved:
          | {
              absolutePath?: string;
              relativePath?: string;
              folder?: string;
              name?: string;
              size?: string;
              sizeBytes?: number;
              mtimeMs?: number;
              updatedAt?: string;
              sha256Prefix?: string;
            }
          | undefined;

        const releaseInFlight = trackInFlightMaterializingDir(originWorkspaceUid, itemId, relDir, originRootPath);
        try {
          saved = await savePastedImageFn(originRootPath, relDir, dataUrl, rawName);
        } catch (err) {
          pushToast(err instanceof Error ? err.message : '保存粘贴截图到磁盘失败', 'error');
          return null;
        } finally {
          releaseInFlight();
        }

        if (!saved || !saved.absolutePath) {
          pushToast('截图未能保存到本地磁盘，已取消写入附件记录', 'error');
          return null;
        }

        const finalName = saved.name || rawName;
        const finalRel = saved.relativePath || `${relDir}/${finalName}`;
        const savedAbsPath = saved.absolutePath;
        const savedFolder = saved.folder || relDir.split('/')[0] || '04 工作记录';
        const savedSize = saved.size || '图片';
        const savedSizeBytes = saved.sizeBytes;
        const savedMtimeMs = saved.mtimeMs;
        const savedSha256Prefix = saved.sha256Prefix;
        const savedUpdatedAt = saved.updatedAt || todayStr();

        await waitForWorkspaceTransition();
        if (isSampleMode.value !== originSampleMode) {
          await persistAttachmentToOriginWorkspace({
            originSampleMode,
            originWorkspaceUid,
            originProjectId,
            itemId,
            relDir,
            effectivePhysicalDir,
            materializesIntoWorkDir: true,
            savedAbsPath,
            buildFileRef: (fileId, targetProjId, targetPinnedDir) => ({
              id: fileId,
              projectId: targetProjId,
              folder: savedFolder,
              relativePath: finalRel,
              name: finalName,
              size: savedSize,
              sizeBytes: savedSizeBytes,
              mtimeMs: savedMtimeMs,
              sha256Prefix: savedSha256Prefix,
              updatedAt: savedUpdatedAt,
              ext,
              status: 'ok',
              acceptanceCode: '',
              linkedItems: [itemId],
              workItemDir: targetPinnedDir,
              isImage: true,
              absolutePath: savedAbsPath,
              preview: `本地截图：${finalRel}`,
            }),
          });
          return null;
        }

        if (activeWorkspaceUid !== originWorkspaceUid) {
          pushToast(
            `附件已落盘至 ${savedAbsPath}，但原工作区在落盘期间已被导入替换或清空，未挂载至新库同名事项`,
            'warn'
          );
          return null;
        }

        const liveItem = workItems.value.find((w) => w.id === itemId);
        if (!liveItem) {
          pushToast(
            `附件已落盘至 ${savedAbsPath}，但目标事项 ${itemId} 已不存在，可通过本地资料扫描恢复`,
            'warn'
          );
          return null;
        }
        const itemMovedProject = liveItem.projectId !== originProjectId;
        const existingLiveBound = liveItem.boundFolderPath
          ? normalizeBoundFolderPath(liveItem.boundFolderPath)
          : '';
        const pinnedDir = existingLiveBound
          ? itemMovedProject && !isLocalAbsolutePath(existingLiveBound) && isLocalAbsolutePath(effectivePhysicalDir)
            ? effectivePhysicalDir
            : existingLiveBound
          : itemMovedProject && isLocalAbsolutePath(effectivePhysicalDir)
            ? effectivePhysicalDir
            : normalizeBoundFolderPath(relDir);

        const fileId = allocateId('F', files.value.map((f) => f.id));
        const refItem: LocalFileRef = {
          id: fileId,
          projectId: liveItem.projectId,
          folder: savedFolder,
          relativePath: finalRel,
          name: finalName,
          size: savedSize,
          sizeBytes: savedSizeBytes,
          mtimeMs: savedMtimeMs,
          sha256Prefix: savedSha256Prefix,
          updatedAt: savedUpdatedAt,
          ext,
          status: 'ok',
          acceptanceCode: '',
          linkedItems: [itemId],
          workItemDir: pinnedDir,
          isImage: true,
          absolutePath: savedAbsPath,
          preview: `本地截图：${finalRel}`,
        };

        files.value.unshift(refItem);
        if (!Array.isArray(liveItem.fileIds)) liveItem.fileIds = [];
        if (!liveItem.fileIds.includes(fileId)) liveItem.fileIds.push(fileId);
        if (
          !liveItem.boundFolderPath ||
          (itemMovedProject &&
            !isLocalAbsolutePath(liveItem.boundFolderPath) &&
            isLocalAbsolutePath(effectivePhysicalDir))
        ) {
          liveItem.boundFolderPath =
            itemMovedProject && isLocalAbsolutePath(effectivePhysicalDir)
              ? effectivePhysicalDir
              : pinnedDir;
          liveItem.expectedFolderPath = liveItem.boundFolderPath;
        }
        persist({ allowDuringTransition: true });
        pushToast(`已保存截图附件：${refItem.name}`, 'success');
        return refItem;
      })();
  }

  async function attachDroppedFileToWorkItem(
    itemId: string,
    fileMeta: { name: string; absolutePath?: string; bytes?: Uint8Array; size?: string; ext?: string },
    mode: 'copy' | 'reference' = 'copy'
  ): Promise<LocalFileRef | null> {
    if (!ensureWorkspaceWritable()) return null;
    const item = workItems.value.find((w) => w.id === itemId);
    const cleanName = fileMeta.name.trim();
    if (!item || !cleanName) return null;
    const proj = getProject(item.projectId);
    const originWorkspaceUid = activeWorkspaceUid;
    const originSampleMode = isSampleMode.value;
    const originRootPath = proj?.rootPath?.trim() || '';
    const originProjectId = item.projectId;
    const relDir = getWorkItemExpectedDir(itemId) || `04 工作记录/未关联合同模块的工作/${item.id}`;
    const effectivePhysicalDir = isLocalAbsolutePath(relDir)
      ? normalizeBoundFolderPath(relDir)
      : originRootPath
        ? normalizeBoundFolderPath(`${normalizeBoundFolderPath(originRootPath)}/${normalizeBoundFolderPath(relDir)}`)
        : normalizeBoundFolderPath(relDir);
    const ext = (fileMeta.ext || cleanName.split('.').pop() || 'file').toLowerCase();
    const isImg = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext);

    const hasValidRoot = Boolean(originRootPath);
    const normalizedBound = item.boundFolderPath ? normalizeBoundFolderPath(item.boundFolderPath) : '';
    const hasAbsoluteBoundDir = isLocalAbsolutePath(normalizedBound);
    const hasTargetLocation = hasValidRoot || hasAbsoluteBoundDir;
    const cleanAbsPath = fileMeta.absolutePath?.trim() || '';
    const materializesIntoWorkDir = mode === 'copy' || !cleanAbsPath;

    const desktopAny = (typeof window !== 'undefined' ? window.desktop : undefined) as
      | (Window['desktop'] & {
          importFileToWorkDir?: (
            rootPath: string,
            relDir: string,
            sourceAbsPath: string,
            mode: 'copy' | 'reference'
          ) => Promise<{
            absolutePath?: string;
            relativePath?: string;
            folder?: string;
            name?: string;
            size?: string;
            sizeBytes?: number;
            mtimeMs?: number;
            updatedAt?: string;
            sha256Prefix?: string;
          }>;
          saveDroppedFileBuffer?: (
            rootPath: string,
            relDir: string,
            fileName: string,
            bytes: Uint8Array
          ) => Promise<{
            absolutePath?: string;
            relativePath?: string;
            folder?: string;
            name?: string;
            size?: string;
            sizeBytes?: number;
            mtimeMs?: number;
            updatedAt?: string;
            sha256Prefix?: string;
          }>;
        })
      | undefined;

    return (async (): Promise<LocalFileRef | null> => {
        let imported:
          | {
              absolutePath?: string;
              relativePath?: string;
              folder?: string;
              name?: string;
              size?: string;
              sizeBytes?: number;
              mtimeMs?: number;
              updatedAt?: string;
              sha256Prefix?: string;
            }
          | undefined;

        if (cleanAbsPath && typeof desktopAny?.importFileToWorkDir === 'function') {
          if (mode === 'copy' && !hasTargetLocation) {
            pushToast('请先为所属项目绑定本地根目录（或为当前事项绑定本地文件夹），再复制附件到本地目录', 'warn');
            return null;
          }
          const releaseInFlight = materializesIntoWorkDir
            ? trackInFlightMaterializingDir(originWorkspaceUid, itemId, relDir, originRootPath)
            : () => undefined;
          try {
            imported = await desktopAny.importFileToWorkDir(originRootPath, relDir, cleanAbsPath, mode);
          } catch (err) {
            pushToast(err instanceof Error ? err.message : '导入附件到事项目录失败', 'error');
            return null;
          } finally {
            releaseInFlight();
          }
        } else if (
          !cleanAbsPath &&
          mode === 'copy' &&
          fileMeta.bytes instanceof Uint8Array &&
          fileMeta.bytes.byteLength > 0 &&
          typeof desktopAny?.saveDroppedFileBuffer === 'function' &&
          hasTargetLocation
        ) {
          const releaseInFlight = trackInFlightMaterializingDir(originWorkspaceUid, itemId, relDir, originRootPath);
          try {
            imported = await desktopAny.saveDroppedFileBuffer(originRootPath, relDir, cleanName, fileMeta.bytes);
          } catch (err) {
            pushToast(err instanceof Error ? err.message : '保存拖入文件到磁盘失败', 'error');
            return null;
          } finally {
            releaseInFlight();
          }
        } else {
          pushToast('未能读取文件的本地真实路径（或项目尚未绑定本地根目录），未添加附件', 'error');
          return null;
        }

        if (!imported || !imported.absolutePath) {
          pushToast('未能读取文件的本地真实路径（或项目尚未绑定本地根目录），未添加附件', 'error');
          return null;
        }

        const finalName = imported.name || cleanName;
        const finalAbs = imported.absolutePath;
        const finalRel = imported.relativePath || `${relDir}/${finalName}`;
        const importedFolder = imported.folder || relDir.split('/')[0] || '04 工作记录';
        const importedSize = imported.size || fileMeta.size || '1.0 KB';
        const importedSizeBytes = imported.sizeBytes;
        const importedMtimeMs = imported.mtimeMs;
        const importedSha256Prefix = imported.sha256Prefix;
        const importedUpdatedAt = imported.updatedAt || todayStr();

        await waitForWorkspaceTransition();
        if (isSampleMode.value !== originSampleMode) {
          await persistAttachmentToOriginWorkspace({
            originSampleMode,
            originWorkspaceUid,
            originProjectId,
            itemId,
            relDir,
            effectivePhysicalDir,
            materializesIntoWorkDir,
            savedAbsPath: finalAbs,
            buildFileRef: (fileId, targetProjId, targetPinnedDir) => ({
              id: fileId,
              projectId: targetProjId,
              folder: importedFolder,
              relativePath: finalRel,
              name: finalName,
              size: importedSize,
              sizeBytes: importedSizeBytes,
              mtimeMs: importedMtimeMs,
              sha256Prefix: importedSha256Prefix,
              updatedAt: importedUpdatedAt,
              ext,
              status: 'ok',
              acceptanceCode: '',
              linkedItems: [itemId],
              ...(materializesIntoWorkDir ? { workItemDir: targetPinnedDir } : {}),
              isImage: isImg,
              absolutePath: finalAbs,
              preview: `本地真实路径：${finalAbs}`,
            }),
          });
          return null;
        }

        if (activeWorkspaceUid !== originWorkspaceUid) {
          pushToast(
            `附件已落盘至 ${finalAbs}，但原工作区在落盘期间已被导入替换或清空，未挂载至新库同名事项`,
            'warn'
          );
          return null;
        }

        const liveItem = workItems.value.find((w) => w.id === itemId);
        if (!liveItem) {
          pushToast(
            `附件已落盘至 ${finalAbs}，但目标事项 ${itemId} 已不存在，可通过本地资料扫描恢复`,
            'warn'
          );
          return null;
        }
        const itemMovedProject = liveItem.projectId !== originProjectId;
        const existingLiveBound = liveItem.boundFolderPath
          ? normalizeBoundFolderPath(liveItem.boundFolderPath)
          : '';
        const pinnedDir = existingLiveBound
          ? itemMovedProject && !isLocalAbsolutePath(existingLiveBound) && isLocalAbsolutePath(effectivePhysicalDir)
            ? effectivePhysicalDir
            : existingLiveBound
          : itemMovedProject && isLocalAbsolutePath(effectivePhysicalDir)
            ? effectivePhysicalDir
            : normalizeBoundFolderPath(relDir);

        const fileId = allocateId('F', files.value.map((f) => f.id));
        const refItem: LocalFileRef = {
          id: fileId,
          projectId: liveItem.projectId,
          folder: importedFolder,
          relativePath: finalRel,
          name: finalName,
          size: importedSize,
          sizeBytes: importedSizeBytes,
          mtimeMs: importedMtimeMs,
          sha256Prefix: importedSha256Prefix,
          updatedAt: importedUpdatedAt,
          ext,
          status: 'ok',
          acceptanceCode: '',
          linkedItems: [itemId],
          ...(materializesIntoWorkDir ? { workItemDir: pinnedDir } : {}),
          isImage: isImg,
          absolutePath: finalAbs,
          preview: `本地真实路径：${finalAbs}`,
        };

        files.value.unshift(refItem);
        if (!Array.isArray(liveItem.fileIds)) liveItem.fileIds = [];
        if (!liveItem.fileIds.includes(fileId)) liveItem.fileIds.push(fileId);
        if (
          materializesIntoWorkDir &&
          (!liveItem.boundFolderPath ||
            (itemMovedProject &&
              !isLocalAbsolutePath(liveItem.boundFolderPath) &&
              isLocalAbsolutePath(effectivePhysicalDir)))
        ) {
          liveItem.boundFolderPath =
            itemMovedProject && isLocalAbsolutePath(effectivePhysicalDir)
              ? effectivePhysicalDir
              : pinnedDir;
          liveItem.expectedFolderPath = liveItem.boundFolderPath;
        }
        persist({ allowDuringTransition: true });
        pushToast(`已关联附件：${refItem.name}`, 'success');
        return refItem;
      })();
  }

  async function migrateWorkItemDirectory(itemId: string, oldDir: string): Promise<boolean> {
    if (!ensureWorkspaceWritable()) return false;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return false;
    const cleanOld = normalizeBoundFolderPath(oldDir);
    if (!cleanOld) return false;

    const proj = getProject(item.projectId);
    if (!proj?.rootPath || !proj.rootPath.trim()) {
      pushToast('所属项目尚未绑定本地根目录，无法迁移事项目录，已保留原目录绑定与文件索引', 'warn');
      return false;
    }

    const desktopAny = (typeof window !== 'undefined' ? window.desktop : undefined) as
      | (Window['desktop'] & {
          relocateWorkSubdirectory?: (
            rootPath: string,
            oldRelDir: string,
            newRelDir: string
          ) => Promise<unknown>;
        })
      | undefined;

    if (typeof desktopAny?.relocateWorkSubdirectory !== 'function') {
      pushToast('当前环境不支持本地事项目录物理迁移，已保留原目录绑定与文件索引', 'warn');
      return false;
    }

    const itemById = new Map<string, WorkItem>(workItems.value.map((w) => [w.id, w]));
    const cleanBound = item.boundFolderPath ? normalizeBoundFolderPath(item.boundFolderPath) : '';
    const oldIsAbs = isLocalAbsolutePath(cleanOld);
    const itemForCompute: WorkItem =
      cleanBound === cleanOld || oldIsAbs ? { ...item, boundFolderPath: undefined } : item;
    const newRelDir = normalizeBoundFolderPath(
      computeExpectedWorkItemRelativeDir(itemForCompute, itemById, contracts.value)
    );
    if (!newRelDir || cleanOld === newRelDir) return false;

    const cleanRootPath = proj.rootPath.trim();
    const relocateFn = desktopAny.relocateWorkSubdirectory;
    const originUid = activeWorkspaceUid;
    const originSampleMode = isSampleMode.value;
    const sep = cleanRootPath.includes('\\') ? '\\' : '/';
    const base = cleanRootPath.replace(/[/\\]+$/, '');
    const destAbsDir = `${base}${sep}${newRelDir.split('/').join(sep)}`;

    const applyMigratedDirToRecords = (targetFiles: LocalFileRef[], targetItem: WorkItem | undefined): void => {
      const targetProjId = targetItem?.projectId ?? item.projectId;
      for (const f of targetFiles) {
        const isLinkedToItem = Array.isArray(f.linkedItems) && f.linkedItems.includes(itemId);
        if (oldIsAbs) {
          const absNorm = f.absolutePath ? normalizeBoundFolderPath(f.absolutePath) : '';
          if (isLinkedToItem && absNorm && (absNorm === cleanOld || absNorm.startsWith(`${cleanOld}/`))) {
            const subRel = absNorm.startsWith(`${cleanOld}/`) ? absNorm.slice(cleanOld.length + 1) : f.name;
            const nextRel = `${newRelDir}/${subRel}`;
            f.relativePath = nextRel;
            f.folder = nextRel.split('/')[0] || f.folder;
            f.workItemDir = newRelDir;
            if (base) {
              f.absolutePath = `${base}${sep}${nextRel.split('/').join(sep)}`;
            }
          }
          continue;
        }
        if (f.projectId !== targetProjId) continue;
        const rel = normalizeBoundFolderPath(f.relativePath || `${f.folder}/${f.name}`);
        const workDir = f.workItemDir ? normalizeBoundFolderPath(f.workItemDir) : '';
        if (workDir === cleanOld || rel === cleanOld || rel.startsWith(`${cleanOld}/`)) {
          const nextRel = rel.startsWith(`${cleanOld}/`)
            ? `${newRelDir}${rel.slice(cleanOld.length)}`
            : `${newRelDir}/${f.name}`;
          f.relativePath = nextRel;
          f.folder = nextRel.split('/')[0] || f.folder;
          f.workItemDir = newRelDir;
          if (base) {
            f.absolutePath = `${base}${sep}${nextRel.split('/').join(sep)}`;
          }
        }
      }
      if (targetItem) {
        const curBound = targetItem.boundFolderPath ? normalizeBoundFolderPath(targetItem.boundFolderPath) : '';
        if (curBound === cleanOld || oldIsAbs || !curBound) {
          targetItem.boundFolderPath = newRelDir;
        }
        targetItem.expectedFolderPath = targetItem.boundFolderPath
          ? normalizeBoundFolderPath(targetItem.boundFolderPath)
          : newRelDir;
      }
    };

    return trackPhysicalFileOp(
      (async (): Promise<boolean> => {
        try {
          const relocRes = (await relocateFn(cleanRootPath, cleanOld, newRelDir)) as
            | { moved?: boolean }
            | undefined;
          if (relocRes && typeof relocRes === 'object' && 'moved' in relocRes && relocRes.moved === false) {
            pushToast('原事项目录在磁盘上不存在或已被外部移动，已保留原文件索引，请先在「本地资料」核查并重定位', 'warn');
            return false;
          }
        } catch (err) {
          pushToast(err instanceof Error ? err.message : '迁移事项目录失败', 'error');
          return false;
        }

        if (isSampleMode.value === originSampleMode && activeWorkspaceUid === originUid) {
          const liveItem = workItems.value.find((w) => w.id === itemId);
          applyMigratedDirToRecords(files.value, liveItem);
          persist({ allowDuringTransition: true });
          pushToast(`已迁移事项目录至：${newRelDir}`, 'success');
          return true;
        }

        if (!window.desktop?.loadWorkspace || !window.desktop?.saveWorkspace) {
          saveError.value = `事项目录已在磁盘迁移至 ${destAbsDir}，但当前环境无法后台写入原工作区索引。切回原工作区后请通过本地资料扫描同步。`;
          pushToast(saveError.value, 'error');
          return false;
        }
        try {
          const originLoaded = await window.desktop.loadWorkspace({
            sampleMode: originSampleMode,
            background: true,
          });
          if (!originLoaded?.data || typeof originLoaded.data !== 'object') {
            throw new Error('原工作区数据库为空或无法读取');
          }
          const originLoadedAny = originLoaded as typeof originLoaded & { workspaceUid?: unknown };
          const originLoadedRootUid =
            typeof originLoadedAny.workspaceUid === 'string' && originLoadedAny.workspaceUid.trim()
              ? originLoadedAny.workspaceUid.trim()
              : '';
          const originWs = JSON.parse(JSON.stringify(originLoaded.data)) as PersistedWorkspaceData & {
            revision?: number;
            workspaceUid?: string;
          };
          const loadedWsUid =
            typeof originWs.workspaceUid === 'string' && originWs.workspaceUid.trim()
              ? originWs.workspaceUid.trim()
              : originLoadedRootUid;
          if (loadedWsUid && originUid && loadedWsUid !== originUid) {
            saveError.value = `事项目录已在磁盘迁移至 ${destAbsDir}，但原工作区已被导入替换或清空，未更新新库目录索引`;
            pushToast(saveError.value, 'warn');
            return false;
          }
          const baseSnap = JSON.parse(JSON.stringify(originWs)) as PersistedWorkspaceData;
          const baseRev = typeof originWs.revision === 'number' ? originWs.revision : undefined;
          if (!Array.isArray(originWs.files)) originWs.files = [];
          const originItem = Array.isArray(originWs.workItems)
            ? originWs.workItems.find((w) => w.id === itemId)
            : undefined;
          applyMigratedDirToRecords(originWs.files, originItem);
          const saveOpts: DesktopSaveOptions = {
            sampleMode: originSampleMode,
            background: true,
            baseRevision: baseRev,
            baseSnapshot: baseSnap,
            expectedWorkspaceUid: originUid,
          };
          const saveRes = await window.desktop.saveWorkspace(originWs, saveOpts);
          const saveResRaw: unknown = saveRes;
          const saveResObj =
            saveResRaw && typeof saveResRaw === 'object'
              ? (saveResRaw as { ok?: boolean; error?: string })
              : null;
          if (
            saveResRaw === false ||
            saveResRaw === null ||
            saveResRaw === undefined ||
            (saveResObj && 'ok' in saveResObj && saveResObj.ok === false)
          ) {
            const errDetail =
              saveResObj && typeof saveResObj.error === 'string' && saveResObj.error
                ? saveResObj.error
                : '后台保存返回失败';
            throw new Error(errDetail);
          }
          pushToast(`已迁移事项目录并后台同步原工作区索引：${newRelDir}`, 'success');
          return true;
        } catch (err) {
          const detail = err instanceof Error ? err.message : '未知错误';
          saveError.value = `事项目录已在磁盘迁移至 ${destAbsDir}，但后台写入原工作区索引失败：${detail}`;
          pushToast(saveError.value, 'error');
          return false;
        }
      })()
    );
  }

  function updateWorkItemStatus(itemId: string, nextStatus: WorkItemStatus): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item || item.recurrence) return;
    if (nextStatus === '已终止') {
      terminatingItemId.value = itemId;
      return;
    }
    applyWorkItemStatusTransition(item, { status: nextStatus, date: todayStr(), actor: getPerson('U-ME').name });
    persist();
    pushToast(`${item.id} 状态已更新为「${nextStatus}」`, 'info');
  }

  function confirmTerminateWorkItem(itemId: string, reason: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item || item.recurrence) return;
    if (!reason.trim()) {
      pushToast('请填写终止原因', 'warn');
      return;
    }
    applyWorkItemStatusTransition(item, {
      status: '已终止', date: todayStr(), actor: getPerson('U-ME').name, reason,
    });
    terminatingItemId.value = null;
    persist();
    openInspector('item', item.id);
    pushToast(`${item.id} 已终止并保留全部历史`, 'warn');
  }

  function recordProgressActivity(
    item: WorkItem,
    cleanText: string,
    options?: { attachmentFileIds?: string[]; actor?: string; date?: string }
  ): void {
    const actDate = options?.date && isStrictYmd(options.date) ? options.date.trim() : todayStr();
    const actActor = options?.actor?.trim() || getPerson('U-ME').name;
    const actId = createActivityId();
    const attachmentFileIds = (options?.attachmentFileIds ?? []).filter(Boolean);

    if (attachmentFileIds.length > 0) {
      if (!Array.isArray(item.fileIds)) item.fileIds = [];
      for (const fid of attachmentFileIds) {
        if (!item.fileIds.includes(fid)) item.fileIds.push(fid);
        const f = files.value.find((x) => x.id === fid);
        if (f) {
          if (!Array.isArray(f.linkedItems)) f.linkedItems = [];
          if (!f.linkedItems.includes(item.id)) f.linkedItems.push(item.id);
          f.activityId = actId;
        }
      }
    }

    const mentions = cleanText
      ? syncMentionsForSource({
          text: cleanText,
          projectId: item.projectId,
          sourceKind: 'activity',
          sourceRefId: actId,
          dueDate: item.dueDate ?? '',
          targetItemId: item.id,
          activityId: actId,
        })
      : [];

    item.activities.unshift({
      id: actId,
      date: actDate,
      actor: actActor,
      kind: 'progress',
      text: cleanText || `上传 ${attachmentFileIds.length} 份推进附件`,
      ...(attachmentFileIds.length > 0 ? { attachmentFileIds } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
    });
    markNonWorklogMove(item, actDate);
  }

  function addWorkItemActivity(
    itemId: string,
    text: string,
    options?: { attachmentFileIds?: string[]; actor?: string; date?: string }
  ): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const item = workItems.value.find((w) => w.id === itemId);
    const cleanText = text.trim();
    const attachmentFileIds = (options?.attachmentFileIds ?? []).filter(Boolean);
    if (!item || (!cleanText && attachmentFileIds.length === 0)) return false;

    recordProgressActivity(item, cleanText, options);
    persist();
    pushToast('已追加推进记录', 'success');
    return true;
  }

  function appendWorkItemProgress(itemId: string, text: string): void {
    addWorkItemActivity(itemId, text);
  }

  function completeWorkItemFollowUp(
    itemId: string,
    options?: { recordProgress?: boolean; progressText?: string }
  ): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return false;
    const noteText = (options?.progressText ?? item.nextAction ?? '').trim();
    item.nextFollowUpAt = '';
    delete item.nextAction;
    if (options?.recordProgress) {
      recordProgressActivity(item, noteText || '已完成跟进待办');
    }
    persist();
    pushToast(options?.recordProgress ? '已完成跟进提醒并记入今日推进' : '已完成跟进提醒', 'success');
    return true;
  }

  function toggleWorkItemAction(itemId: string, actionId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    const act = item?.actions.find((a) => a.id === actionId);
    if (!item || !act) return;
    act.done = !act.done;
    markNonWorklogMove(item, todayStr());
    persist();
  }

  function truncateMentionTitle(text: string, maxLength: number): string {
    let result = '';
    let remaining = maxLength;
    for (const part of splitMentionText(text, people.value)) {
      const visible = part.display || part.text;
      if (part.mentioned) {
        if (visible.length > remaining) break;
        result += part.text;
        remaining -= visible.length;
      } else {
        result += part.text.slice(0, remaining);
        remaining -= Math.min(part.text.length, remaining);
      }
      if (remaining <= 0) break;
    }
    return result.trim();
  }

  function addSignal(raw: string, projectId: string, mentions: string[]): SignalCapture | null {
    if (!ensureWorkspaceWritable()) return null;
    const now = new Date();
    const stamp = `${todayStr()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const signalId = allocateId('SIG', signals.value.map((s) => s.id));
    registerTemporaryMentions(raw);
    const personIds = Array.from(new Set([
      ...mentions,
      ...extractMentionedPersonIds(raw, people.value.filter((p) => !p.archived)),
    ])).filter((id) => people.value.some((p) => p.id === id && !p.archived));
    const signal: SignalCapture = {
      id: signalId,
      createdAt: stamp,
      projectId,
      raw,
      mentions: personIds,
      sourceHint: '全局速记 (⌃Space)',
      aiSuggestion: projectId ? '已识别归属项目，可在收件箱一键转为正式事项或选择已有事项并入。' : '建议稍后归类到具体项目。',
    };
    signals.value.unshift(signal);
    persist();
    pushToast('已存入信息收件箱（待梳理）', 'info');
    return signal;
  }

  /** Update an unpersisted quick-capture signal in place when retrying after a failed save. */
  function updatePendingSignal(signalId: string, raw: string, projectId: string, mentions: string[]): SignalCapture | null {
    if (!ensureWorkspaceWritable()) return null;
    const sig = signals.value.find((s) => s.id === signalId);
    if (!sig) return null;
    registerTemporaryMentions(raw);
    const personIds = Array.from(new Set([
      ...mentions,
      ...extractMentionedPersonIds(raw, people.value.filter((p) => !p.archived)),
    ])).filter((id) => people.value.some((p) => p.id === id && !p.archived));
    sig.raw = raw;
    sig.projectId = projectId;
    sig.mentions = personIds;
    sig.aiSuggestion = projectId ? '已识别归属项目，可在收件箱一键转为正式事项或选择已有事项并入。' : '建议稍后归类到具体项目。';
    persist();
    return sig;
  }

  /** Update an unpersisted quick-capture work item in place when retrying after a failed save. */
  function updatePendingQuickCaptureItem(
    itemId: string,
    input: {
      title: string;
      summary: string;
      type: CanonicalWorkItemType;
      projectId: string;
      dueDate: string;
      contractId: string;
      contractModuleId: string;
      contractScope?: ContractScope;
      rawText: string;
      sourceLabel: string;
    }
  ): WorkItem | null {
    if (!ensureWorkspaceWritable()) return null;
    const cleanTitle = input.title.trim();
    if (!cleanTitle) return null;
    const cleanDue = input.dueDate.trim();
    if (cleanDue && !isValidCalendarDate(cleanDue)) {
      pushToast('请填写有效的截止日期', 'warn');
      return null;
    }
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return null;
    item.participantIds = [];
    updateWorkItem(itemId, {
      title: cleanTitle,
      summary: input.summary,
      type: input.type,
      projectId: input.projectId,
      dueDate: cleanDue,
      contractId: input.contractId,
      contractModuleId: input.contractModuleId,
      contractScope: input.contractScope ?? '',
    });
    if (!input.contractModuleId && !input.contractId) {
      delete item.attributionMode;
    }
    if (item.sources.length > 0) {
      item.sources[0] = { id: item.sources[0].id, type: '手工记录', refId: '', label: input.sourceLabel, quote: input.rawText };
    }
    if (item.activities[0]?.kind === 'created') {
      item.activities[0].text = `新建${item.type}。`;
    }
    persist();
    return item;
  }

  /** Discard an unpersisted quick-capture record if the user switches capture mode before retry succeeds. */
  function discardPendingQuickCapture(kind: 'signal' | 'item', id: string): boolean {
    if (!ensureWorkspaceWritable()) return false;
    if (kind === 'signal') {
      const idx = signals.value.findIndex((s) => s.id === id);
      if (idx < 0) return false;
      const hasLinks = workItems.value.some((item) => (item.sources ?? []).some((source) => source.refId === id));
      if (hasLinks) {
        pushToast('该速记已关联其他记录，不能在切换录入方式时丢弃；请保留并先处理关联', 'warn');
        return false;
      }
      signals.value.splice(idx, 1);
      persist();
      return true;
    }
    const idx = workItems.value.findIndex((w) => w.id === id);
    if (idx < 0) return false;
    const item = workItems.value[idx];
    const hasLinks =
      workItems.value.some((w) => w.parentId === id || (w.id !== id && (w.linkedItemIds ?? []).includes(id))) ||
      worklogs.value.some((wl) => wl.itemId === id) ||
      files.value.some((f) => (f.linkedItems ?? []).includes(id)) ||
      meetings.value.some((m) => (m.candidates ?? []).some((c) => c.targetItemId === id || c.parentId === id)) ||
      risks.value.some((risk) => risk.linkedItemId === id) ||
      contracts.value.some((contract) => (contract.clauses ?? []).some((clause) => (clause.linkedItemIds ?? []).includes(id))) ||
      Boolean(item.fileIds?.length || item.linkedItemIds?.length || item.actions?.length || item.assignments?.length ||
        item.recurringCompletions?.length || item.activities?.some((activity) => activity.kind !== 'created'));
    if (hasLinks) {
      pushToast('该速记已关联其他记录或新增内容，不能在切换录入方式时丢弃；请保留并先处理关联', 'warn');
      return false;
    }
    workItems.value.splice(idx, 1);
    if (inspector.value?.type === 'item' && inspector.value.id === id) inspector.value = null;
    persist();
    return true;
  }

  function convertSignalToWorkItem(
    signalId: string,
    targetType: CanonicalWorkItemType = '任务'
  ): WorkItem | null {
    if (!ensureWorkspaceWritable()) return null;
    const idx = signals.value.findIndex((s) => s.id === signalId);
    if (idx < 0) return null;
    const sig = signals.value[idx];
    const { title: cleanTitle, summary } = splitQuickCapture(sig.raw);
    const extractedMentions = extractMentionedPersonIds(sig.raw, people.value.filter((p) => !p.archived));
    const mergedMentions = Array.from(new Set([...(sig.mentions ?? []), ...extractedMentions])).filter(Boolean);
    const resolvedType: CanonicalWorkItemType = targetType === '需求' ? '需求' : '任务';
    const item = createWorkItem({
      title: cleanTitle || '收件箱事项',
      type: resolvedType,
      projectId: sig.projectId || '',
      ownerId: 'U-ME',
      status: '待确认',
      summary,
      sources: [{ type: '手工记录', refId: sig.id, label: `信息收件箱 · ${sig.createdAt}`, quote: sig.raw }],
      skipItemBodyMentions: true,
    });
    if (!item) return null;
    addMentionParticipants(item, mergedMentions);
    signals.value.splice(idx, 1);
    persist();
    return item;
  }

  function promoteSignalToWorkItem(
    signalId: string,
    targetType: CanonicalWorkItemType = '任务'
  ): WorkItem | null {
    return convertSignalToWorkItem(signalId, targetType);
  }

  function appendSignalToExistingItem(signalId: string, targetItemId: string): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const idx = signals.value.findIndex((s) => s.id === signalId);
    if (idx < 0) return false;
    const target = workItems.value.find((w) => w.id === targetItemId);
    if (!target) {
      pushToast('请选择要并入的目标事项', 'warn');
      return false;
    }
    const sig = signals.value[idx];
    addMentionParticipants(target, [...(sig.mentions ?? []), ...extractMentionedPersonIds(sig.raw, people.value)]);
    const today = todayStr();
    target.activities.unshift({ id: createActivityId(), date: today, actor: '收件箱归并', kind: 'progress', text: sig.raw });
    target.sources.push({ id: createChildId('SRC'), type: '手工记录', refId: sig.id, label: `收件箱归并 · ${sig.createdAt}`, quote: sig.raw });
    markNonWorklogMove(target, today);
    signals.value.splice(idx, 1);
    persist();
    openInspector('item', target.id, 'timeline');
    pushToast(`已归并至 ${target.id} · ${target.title.slice(0, 14)}`, 'success');
    return true;
  }

  function dropSignal(signalId: string): void {
    if (!ensureWorkspaceWritable()) return;
    signals.value = signals.value.filter((s) => s.id !== signalId);
    persist();
    pushToast('已归档该条原始信息', 'info');
  }

  function confirmMeetingCandidate(meetingId: string, candidateId: string, projectIdOverride?: string): void {
    if (!ensureWorkspaceWritable()) return;
    const mtg = meetings.value.find((m) => m.id === meetingId);
    const cand = mtg?.candidates.find((c) => c.id === candidateId);
    if (!mtg || !cand || cand.confirmed ||
        (cand.deletedTargetItemTitle && !isDeletedMeetingCandidateBeingHandled(meetingId, candidateId))) return;
    const today = todayStr();
    if (cand.mode === 'append') {
      const target = workItems.value.find((w) => w.id === cand.targetItemId);
      if (!target) {
        pushToast('目标事项不存在或尚未选择，会议行动未写入台账', 'warn');
        return;
      }
      const actId = createActivityId();
      const actText = `来自《${mtg.title}》：@${getPerson(cand.ownerId).name} ${cand.text}`;
      const mentions = meetingMentionIds(mtg, cand);
      addMentionParticipants(target, mentions);
      target.activities.unshift({
        id: actId,
        date: today,
        actor: '会议行动确认',
        kind: 'meeting',
        text: actText,
        ...(mentions.length ? { mentions } : {}),
      });
      target.sources.push({ id: createChildId('SRC'), type: '会议原文', refId: mtg.id, label: mtg.title, quote: cand.text });
      markNonWorklogMove(target, today);
      delete cand.deletedTargetItemTitle;
      reopenedDeletedMeetingCandidates.value.delete(deletedMeetingCandidateKey(meetingId, candidateId));
      cand.confirmed = true;
      persist();
      openInspector('item', cand.targetItemId, 'timeline');
      pushToast(`已将会议行动追加至 ${cand.targetItemId}`, 'success');
    } else {
      const targetProjId =
        projectIdOverride !== undefined
          ? projectIdOverride
          : (cand.projectId ?? (mtg.projectId || mtg.relatedProjectIds[0] || activeTab.value.projectId || ''));
      const inheritedRelatedProjectIds = Array.from(
        new Set([mtg.projectId, ...(mtg.relatedProjectIds ?? [])].filter((pid) => Boolean(pid) && pid !== targetProjId))
      );
      const item = createWorkItem({
        title: cand.text,
        type: cand.itemType === '需求' ? '需求' : '任务',
        projectId: targetProjId,
        relatedProjectIds: inheritedRelatedProjectIds,
        ownerId: cand.ownerId,
        dueDate: cand.dueDate || '',
        parentId: cand.parentId || null,
        contractModuleId: cand.contractModuleId || undefined,
        summary: `由会议《${mtg.title}》确认生成的行动事项。`,
        sources: [{ type: '会议原文', refId: mtg.id, label: mtg.title, quote: cand.text }],
        skipItemBodyMentions: true,
      });
      if (!item) return;
      delete cand.deletedTargetItemTitle;
      reopenedDeletedMeetingCandidates.value.delete(deletedMeetingCandidateKey(meetingId, candidateId));
      addMentionParticipants(item, meetingMentionIds(mtg, cand));
      cand.targetItemId = item.id;
      cand.projectId = item.projectId;
      cand.confirmed = true;
      syncMentionsForSource({
        text: cand.text,
        projectId: item.projectId,
        sourceKind: 'meeting',
        sourceRefId: `cand:${cand.id}`,
        dueDate: item.dueDate ?? '',
        targetItemId: item.id,
        meetingId: mtg.id,
      });
      persist();
    }
  }

  function addLocalFileReference(
    projectId: string,
    folder: string,
    name: string,
    ext: string,
    absolutePath?: string,
    size = '1.0 KB',
    meta?: { relativePath?: string; sizeBytes?: number; mtimeMs?: number; sha256Prefix?: string }
  ): LocalFileRef {
    if (!ensureWorkspaceWritable()) return null as unknown as LocalFileRef;
    const id = allocateId('F', files.value.map((f) => f.id));
    const refItem: LocalFileRef = {
      id,
      projectId,
      folder,
      relativePath: meta?.relativePath || (folder && folder !== '99-未归档' ? `${folder}/${name}` : name),
      name,
      size,
      sizeBytes: meta?.sizeBytes,
      mtimeMs: meta?.mtimeMs,
      sha256Prefix: meta?.sha256Prefix,
      updatedAt: todayStr(),
      ext,
      status: 'ok',
      acceptanceCode: '',
      linkedItems: [],
      absolutePath,
      preview: absolutePath
        ? `本地真实路径：${absolutePath}`
        : `目录：${folder} / ${name}（未复制物理文件，仅保存路径引用）`,
    };
    files.value.unshift(refItem);
    persist();
    openInspector('file', id);
    pushToast(`已建立本地文件引用：${name}`, 'success');
    return refItem;
  }

  async function relinkFile(fileId: string): Promise<boolean> {
    if (!ensureWorkspaceWritable()) return false;
    const file = files.value.find((f) => f.id === fileId);
    if (!file) return false;
    const originUid = activeWorkspaceUid;

    // Step 1: Verify detectedCandidate actually exists on disk before trusting it
    if (file.detectedCandidate) {
      if (window.desktop?.checkPathsExist) {
        const checks = await window.desktop.checkPathsExist([file.detectedCandidate]);
        if (workspaceTransitionLabel.value || activeWorkspaceUid !== originUid) return false;
        if (checks[file.detectedCandidate]) {
          const newName = file.detectedCandidate.split(/[/\\]/).pop() || file.name;
          file.name = newName;
          file.absolutePath = file.detectedCandidate;
          file.detectedCandidate = undefined;
          file.status = 'ok';
          file.preview = `本地真实磁盘路径：${file.absolutePath}`;
          persist();
          pushToast(`已核验并修复真实路径映射：${newName}`, 'success');
          return true;
        }
      }
    }

    // Step 2: No verified candidate — prompt user to pick the real relocated file on disk
    if (window.desktop?.selectFiles) {
      try {
        const picked = await window.desktop.selectFiles();
        if (workspaceTransitionLabel.value || activeWorkspaceUid !== originUid) return false;
        if (picked.length === 0) {
          pushToast('未选择新路径，文件仍保持「失联」状态', 'warn');
          return false;
        }
        const target = picked[0];
        const proj = getProject(file.projectId);
        let rel = file.relativePath || target.name;
        let folder = file.folder;
        if (proj?.rootPath) {
          const normRoot = proj.rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
          const normAbs = target.absolutePath.replace(/\\/g, '/');
          if (normAbs.startsWith(`${normRoot}/`)) {
            rel = normAbs.slice(normRoot.length + 1);
            const parts = rel.split('/');
            folder = parts.length > 1 ? parts[0] : '99-未归档';
          }
        }
        file.name = target.name;
        file.ext = target.ext;
        file.size = target.size;
        file.sizeBytes = target.sizeBytes;
        file.mtimeMs = target.mtimeMs;
        file.updatedAt = target.updatedAt;
        file.sha256Prefix = target.sha256Prefix;
        file.absolutePath = target.absolutePath;
        file.relativePath = rel;
        file.folder = folder;
        file.detectedCandidate = undefined;
        file.status = 'ok';
        file.preview = `本地真实磁盘路径：${target.absolutePath}`;
        persist();
        pushToast(`已重新绑定本地真实文件：${target.name}`, 'success');
        return true;
      } catch {
        pushToast('选取本地文件失败，文件仍保持「失联」状态', 'error');
        return false;
      }
    }

    pushToast('未找到可用的本地候选路径，请在桌面端手动重新定位该文件（不会虚假标记为正常）', 'warn');
    return false;
  }

  async function archiveUnsortedFile(fileId: string, targetFolder = '06-事项资料'): Promise<boolean> {
    if (!ensureWorkspaceWritable()) return false;
    const file = files.value.find((f) => f.id === fileId);
    if (!file) return false;
    const proj = getProject(file.projectId);
    if (!proj?.rootPath) {
      pushToast('项目尚未绑定本地根目录，无法执行物理文件归档移动', 'warn');
      return false;
    }
    if (!file.absolutePath) {
      pushToast('该文件缺少本地真实路径，无法执行磁盘归档，请先重新定位文件', 'warn');
      return false;
    }
    if (!window.desktop?.moveDiskFile) {
      pushToast('物理文件归档移动仅在 Electron 桌面端可用', 'warn');
      return false;
    }
    return moveOrRenameFile(fileId, targetFolder, file.name);
  }

  function mergeScannedDiskFiles(
    projectId: string,
    scanned: Array<{
      folder: string;
      relativePath?: string;
      name: string;
      size: string;
      sizeBytes?: number;
      mtimeMs?: number;
      sha256Prefix?: string;
      updatedAt: string;
      ext: string;
      absolutePath: string;
    }>,
    options?: { allowDuringTransition?: boolean }
  ): number {
    if (!options?.allowDuringTransition && !ensureWorkspaceWritable()) return 0;
    let added = 0;
    for (const sf of scanned) {
      const existing = files.value.find((f) => {
        if (f.projectId !== projectId) return false;
        if (f.absolutePath && sf.absolutePath && f.absolutePath === sf.absolutePath) return true;
        if (f.relativePath && sf.relativePath) return f.relativePath === sf.relativePath;
        if (!f.relativePath && !sf.relativePath) return f.folder === sf.folder && f.name === sf.name;
        return false;
      });
      if (existing) {
        existing.absolutePath = sf.absolutePath;
        existing.relativePath = sf.relativePath || existing.relativePath;
        existing.size = sf.size;
        existing.sizeBytes = sf.sizeBytes ?? existing.sizeBytes;
        existing.mtimeMs = sf.mtimeMs ?? existing.mtimeMs;
        existing.sha256Prefix = sf.sha256Prefix ?? existing.sha256Prefix;
        existing.updatedAt = sf.updatedAt;
        existing.status = 'ok';
      } else {
        files.value.unshift({
          id: allocateId('F', files.value.map((f) => f.id)),
          projectId,
          folder: sf.folder,
          relativePath: sf.relativePath || `${sf.folder}/${sf.name}`,
          name: sf.name,
          size: sf.size,
          sizeBytes: sf.sizeBytes,
          mtimeMs: sf.mtimeMs,
          sha256Prefix: sf.sha256Prefix,
          updatedAt: sf.updatedAt,
          ext: sf.ext,
          status: 'ok',
          acceptanceCode: '',
          linkedItems: [],
          absolutePath: sf.absolutePath,
          preview: `本地真实磁盘路径：${sf.absolutePath}`,
        });
        added += 1;
      }
    }
    if (added > 0 || scanned.length > 0) persist({ allowDuringTransition: options?.allowDuringTransition });
    return added;
  }

  function toggleInstallmentCondition(contractId: string, installmentId: string, condIdx: number): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    if (!ins || !ins.conditions[condIdx]) return;
    ins.conditions[condIdx].met = !ins.conditions[condIdx].met;
    persist();
  }

  function toggleInstallmentMaterial(contractId: string, installmentId: string, matIdx: number): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    const mat = ins?.applyMaterials[matIdx];
    if (!mat) return;
    mat.ready = !mat.ready;
    persist();
    pushToast(mat.ready ? `已标记材料就绪并保存：${mat.name}` : `已取消就绪标记并保存：${mat.name}`, 'info');
  }

  // --------------------------------------------------------------------------
  // Worklogs: Arbitrary Date + Any Person + Nullable Hours + Edit & Delete
  // --------------------------------------------------------------------------
  function syncProjectUsedDays(projectId: string): void {
    if (!projectId) return;
    const proj = getProject(projectId);
    if (!proj) return;
    const sumH = getProjectLoggedHours(projectId);
    proj.usedDays = hoursToManDays(sumH);
  }

  function markNonWorklogMove(item: WorkItem, date: string): void {
    if (!isStrictYmd(date)) return;
    if (!item.nonWorklogMovedAt || date > item.nonWorklogMovedAt) {
      item.nonWorklogMovedAt = date;
    }
    if (!item.lastMovedAt || date > item.lastMovedAt) {
      item.lastMovedAt = date;
    }
  }

  const { addWorklog, updateWorklog, deleteWorklog } = createWorklogActions({
    workItems, worklogs, worklogById, meetings, contracts, files, people, ensureWorkspaceWritable,
    todayStr, allocateId, getPerson, isKnownRecurringOccurrence, materializeMeetingOccurrence,
    registerTemporaryMentions, addMentionParticipants, syncMentionsForSource, syncProjectUsedDays,
    persist,
    persistWorklog: (op, wl, isNew, outcome) => {
      const wlCopy = JSON.parse(JSON.stringify(wl)) as Worklog;
      let expected = wlCopy;
      const notification = outcome ? prepareToast(outcome.message, outcome.level) : undefined;
      const confirmation = notification ? queueRecordConfirmation(`worklogs:${wl.id}`, notification, (snapshot) => {
        const saved = snapshot.worklogs?.find((entry) => entry.id === expected.id);
        return op === 'delete' ? !saved : sameRecordValue(saved, expected);
      }) : undefined;
      if (confirmation && op === 'save') {
        confirmation.rebase = (sent, rebasedSent, live, rebasedLive, sentRemaps, liveRemaps) => {
          const fromLive = live.worklogs?.find((entry) => entry.id === expected.id);
          const fromSent = sent.worklogs?.find((entry) => entry.id === expected.id);
          const useLive = sameRecordValue(fromLive, expected);
          if (!useLive && !sameRecordValue(fromSent, expected)) return;
          const newId = (useLive ? liveRemaps : sentRemaps).worklogs?.[expected.id] ?? expected.id;
          const rebased = (useLive ? rebasedLive : rebasedSent).worklogs?.find((entry) => entry.id === newId);
          if (rebased) {
            expected = rebased;
            confirmation.key = `worklogs:${newId}`;
          }
        };
      }
      if (op === 'save') {
        if (!window.desktop?.saveWorklogRecord || !tryPersistRecordDirect('worklogs', (ctx) =>
          window.desktop!.saveWorklogRecord!({
            ...ctx,
            worklog: wlCopy as unknown as Record<string, unknown>,
            ...(isNew ? { sortOrder: 0 } : {}),
            ...(notification ? { notification } : {}),
          }), confirmation)) {
          persist();
        }
      } else {
        if (!window.desktop?.deleteWorklogRecord || !tryPersistRecordDirect('worklogs', (ctx) =>
          window.desktop!.deleteWorklogRecord!({
            ...ctx,
            id: wl.id,
            ...(notification ? { notification } : {}),
          }), confirmation)) {
          persist();
        }
      }
    },
    pushToast,
  });

  const { freezeWeeklySnapshot, freezeMonthlySnapshot, createReport, updateReport, deleteReport } = createReportActions({
    reportSnapshots, worklogs, hoursPerDay, ensureWorkspaceWritable, getCurrentWeekWorklogs,
    getProject, getPerson, hoursToManDays, todayStr, persist, pushToast, registerTemporaryMentions, noteMentionText,
  });

  // --------------------------------------------------------------------------
  // AI Memory & Same-Core CLI Runner
  // --------------------------------------------------------------------------
  function askAi(question: string): void {
    const q = question.trim();
    if (!q) return;
    aiHistory.value.push({ role: 'user', text: q });
    const today = currentDate.value;
    const stale = workItems.value.filter(
      (w) => (getItemStaleDays(w, today) ?? 0) >= 14 && w.status !== '已完成' && w.status !== '已终止'
    );
    const terminatedOrPaused = workItems.value.filter((w) => w.status === '已搁置' || w.status === '已终止');

    if (workItems.value.length === 0 && projects.value.length === 0) {
      aiHistory.value.push({
        role: 'assistant',
        text: '当前工作区为纯净生产状态，还没有录入项目或事项。点击「+ 新建项目」绑定本地目录后，我即可基于你的真实资料提供溯源分析。',
        cites: [],
      });
      return;
    }

    if (q.includes('领导') || q.includes('搁置') || q.includes('终止')) {
      aiHistory.value.push({
        role: 'assistant',
        text: terminatedOrPaused.length
          ? `共检索到 ${terminatedOrPaused.length} 项已搁置或已终止事项：\n` +
          terminatedOrPaused.map((w) => `• ${w.id} ${w.title}（${w.status}）${w.terminationReason ? ` — ${w.terminationReason}` : ''}`).join('\n')
          : '当前台账中暂无「已搁置」或「已终止」的事项。',
        cites: terminatedOrPaused.slice(0, 5).map((w) => ({ type: 'item', id: w.id, label: `${w.id} ${w.status}` })),
      });
    } else if (q.includes('14天') || q.includes('停滞')) {
      aiHistory.value.push({
        role: 'assistant',
        text: stale.length
          ? `共检测到 ${stale.length} 项超过 14 天未推进的活跃事项：\n` +
            stale.map((w) => `• ${w.id} ${w.title}（${w.status}，已 ${getItemStaleDays(w, today)} 天未动）`).join('\n')
          : '未检测到超过 14 天停滞的活跃事项；未记录推进时间的事项需单独核对。',
        cites: stale.slice(0, 5).map((w) => ({ type: 'item', id: w.id, label: w.id })),
      });
    } else {
      const week = getWeekRange(today);
      const weekLogs = getCurrentWeekWorklogs(null, today).filter((l) => !isPlannedWorklog(l));
      const weekH = weekLogs.reduce((s, l) => s + (l.hours ?? 0), 0);
      aiHistory.value.push({
        role: 'assistant',
        text: `当前纳管 ${activeProjects.value.length} 个活跃项目（另有 ${archivedProjects.value.length} 个已归档）、${workItems.value.length} 条滚动事项、${files.value.length} 份本地映射资料；本周（${week.label}）已登记工时 ${weekH.toFixed(1)}h（${hoursToManDays(weekH).toFixed(2)} 人天），路径失联文件 ${brokenFileCount.value} 份。`,
        cites: workItems.value.slice(0, 3).map((w) => ({ type: 'item', id: w.id, label: `${w.id} ${w.title.slice(0, 12)}` })),
      });
    }
  }

  function runCliCommand(rawCmd: string): void {
    const cmd = rawCmd.trim();
    if (!cmd) return;
    cliLines.value.push(`$ ${cmd}`);
    const today = todayStr();
    const week = getWeekRange(today);

    if (cmd === 'help') {
      cliLines.value.push(
        '可用同源命令（终端可运行 pnpm run pmbook -- <命令> 直接操作 SQLite）：\n' +
        '  pmbook items stale --days 14              查询长期未推进事项\n' +
        '  pmbook resources inventory                盘点本地资料与失联引用\n' +
        '  pmbook people load [--all]                汇总人员池本周(或全部)已登记工时\n' +
        '  pmbook reports preview                    生成本周带来源引用的周报草稿\n' +
        '  clear                                     清屏'
      );
    } else if (cmd === 'clear') {
      cliLines.value = [];
    } else if (cmd.includes('items stale')) {
      const daysMatch = /--days\s+(\d+)/.exec(cmd);
      const minDays = daysMatch ? Number(daysMatch[1]) : 14;
      const list = workItems.value.filter((w) => {
        const staleDays = getItemStaleDays(w, today);
        return staleDays !== null && staleDays >= minDays && w.status !== '已完成' && w.status !== '已终止';
      });
      cliLines.value.push(
        JSON.stringify(
          list.map((w) => ({ id: w.id, status: w.status, staleDays: getItemStaleDays(w, today), title: w.title })),
          null,
          2
        )
      );
    } else if (cmd.includes('resources inventory')) {
      cliLines.value.push(
        JSON.stringify(
          {
            activeProjects: activeProjects.value.length,
            totalFiles: files.value.length,
            unsorted99: files.value.filter((f) => f.folder === '99-未归档').length,
            brokenLinks: files.value.filter((f) => f.status === 'missing').map((f) => ({ id: f.id, name: f.name })),
          },
          null,
          2
        )
      );
    } else if (cmd.includes('people load')) {
      const targetLogs = (cmd.includes('--all') ? worklogs.value : getCurrentWeekWorklogs(null, today)).filter(
        (l) => !isPlannedWorklog(l)
      );
      const map: Record<string, number> = {};
      targetLogs.forEach((l) => {
        if (typeof l.hours === 'number') map[l.personId] = (map[l.personId] || 0) + l.hours;
      });
      const scopeLabel = cmd.includes('--all') ? '全部历史' : `本周 ${week.label}`;
      cliLines.value.push(
        Object.keys(map).length
          ? `[${scopeLabel} · 已登记工时]\n` +
          Object.entries(map)
            .map(([uid, h]) => `${getPerson(uid).name.padEnd(14, ' ')}  ${h.toFixed(1)}h  (${hoursToManDays(h).toFixed(2)} 人天)`)
            .join('\n')
          : `[${scopeLabel}] 暂无已登记工时。`
      );
    } else if (cmd.includes('reports preview')) {
      const weekLogs = getCurrentWeekWorklogs(null, today).filter((l) => !isPlannedWorklog(l));
      const sum = weekLogs.reduce((s, l) => s + (l.hours ?? 0), 0);
      cliLines.value.push(
        `# 周报草稿 (${week.label})\n- 统计区间：${week.start} ~ ${week.end}\n- 本周记录：${weekLogs.length} 条 · 已登记 ${sum.toFixed(1)}h (${hoursToManDays(sum).toFixed(2)} 人天)`
      );
    } else {
      cliLines.value.push(`未知命令：${cmd}（输入 help 查看可用命令）`);
    }
  }

  // --------------------------------------------------------------------------
  // Free Notes (Obsidian-style Rich Scratchpad) + Meeting Media + Contract Full CRUD

  // --------------------------------------------------------------------------
  function noteMentionText(html: string): string {
    return html.replace(/<span\b([^>]*)>([\s\S]*?)<\/span>/gi, (whole, attrs: string, body: string) => {
      const id = /\bdata-person-id=["']([\w.-]{1,80})["']/i.exec(attrs)?.[1];
      const name = body.replace(/<[^>]*>/g, '').trim();
      const person = id ? people.value.find((entry) => entry.id === id) : undefined;
      return id && /\bpm-mention\b/.test(attrs) && name.startsWith('@')
        ? ` @${person ? mentionName(person) : name.slice(1)}(${id}) `
        : whole;
    }).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ');
  }

  function persistNoteDirect(op: 'save' | 'delete', noteOrId: FreeNote | string, isNew = false): void {
    if (op === 'save') {
      const noteCopy = JSON.parse(JSON.stringify(noteOrId)) as FreeNote;
      if (!window.desktop?.saveNoteRecord || !tryPersistRecordDirect('notes', (ctx) =>
        window.desktop!.saveNoteRecord!({
          ...ctx,
          note: noteCopy as unknown as Record<string, unknown>,
          ...(isNew ? { sortOrder: 0 } : {}),
        })
      )) {
        persist();
      }
    } else {
      const id = String(noteOrId);
      const notification = prepareToast('已删除该条自由笔记', 'info');
      const confirmation = queueRecordConfirmation(`notes:${id}`, notification,
        (snapshot) => !snapshot.notes?.some((entry) => entry.id === id));
      if (!window.desktop?.deleteNoteRecord || !tryPersistRecordDirect('notes', (ctx) =>
        window.desktop!.deleteNoteRecord!({ ...ctx, id, notification }), confirmation)) {
        persist();
      }
    }
  }

  function normalizeNoteLinks(ids: string[] | undefined, allowed: Array<{ id: string }>): string[] | null {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim())) return null;
    const unique = [...new Set(ids.map((id) => id.trim()))];
    const known = new Set(allowed.map((entry) => entry.id));
    return unique.every((id) => known.has(id)) ? unique : null;
  }

  function createNote(input?: { title?: string; projectId?: string; contentHtml?: string; tags?: string[];
    linkedMeetingIds?: string[]; linkedItemIds?: string[] }): FreeNote {
    if (!ensureWorkspaceWritable()) return null as unknown as FreeNote;
    const linkedMeetingIds = normalizeNoteLinks(input?.linkedMeetingIds, meetings.value);
    const linkedItemIds = normalizeNoteLinks(input?.linkedItemIds, workItems.value);
    if (!linkedMeetingIds || !linkedItemIds) {
      pushToast('关联的会议或需求任务不存在，请重新选择', 'warn');
      return null as unknown as FreeNote;
    }
    const now = new Date();
    const stamp = `${todayStr()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const note: FreeNote = {
      id: allocateId('NOTE', notes.value.map((n) => n.id)),
      title: input?.title?.trim() || `未命名笔记 ${todayStr()}`,
      projectId: input?.projectId ?? activeTab.value.projectId ?? '',
      ...(input?.linkedMeetingIds ? { linkedMeetingIds } : {}),
      ...(input?.linkedItemIds ? { linkedItemIds } : {}),
      tags: input?.tags ?? [],
      contentHtml: input?.contentHtml ?? '',
      pinned: false,
      createdAt: stamp,
      updatedAt: stamp,
    };
    notes.value.unshift(note);
    if (note.contentHtml.includes('@')) {
      syncMentionsForSource({ text: noteMentionText(note.contentHtml), projectId: note.projectId, sourceKind: 'note', sourceRefId: note.id });
    }
    persistNoteDirect('save', note, true);
    return note;
  }

  function updateNote(noteId: string, patch: Partial<Pick<FreeNote, 'title' | 'projectId' | 'tags' | 'contentHtml' | 'pinned' | 'linkedMeetingIds' | 'linkedItemIds'>>): void {
    if (!ensureWorkspaceWritable()) return;
    const note = notes.value.find((n) => n.id === noteId);
    if (!note) return;
    const linkedMeetingIds = patch.linkedMeetingIds === undefined ? undefined : normalizeNoteLinks(patch.linkedMeetingIds, meetings.value);
    const linkedItemIds = patch.linkedItemIds === undefined ? undefined : normalizeNoteLinks(patch.linkedItemIds, workItems.value);
    if (linkedMeetingIds === null || linkedItemIds === null) {
      pushToast('关联的会议或需求任务不存在，请重新选择', 'warn');
      return;
    }
    if (linkedMeetingIds !== undefined) note.linkedMeetingIds = linkedMeetingIds;
    if (linkedItemIds !== undefined) note.linkedItemIds = linkedItemIds;
    if (patch.title !== undefined) note.title = patch.title;
    if (patch.projectId !== undefined) note.projectId = patch.projectId;
    if (patch.tags !== undefined) note.tags = patch.tags;
    if (patch.contentHtml !== undefined) note.contentHtml = patch.contentHtml;
    if (patch.pinned !== undefined) note.pinned = patch.pinned;
    if (patch.contentHtml !== undefined || patch.projectId !== undefined) {
      syncMentionsForSource({ text: noteMentionText(note.contentHtml), projectId: note.projectId, sourceKind: 'note', sourceRefId: note.id });
    }
    const now = new Date();
    note.updatedAt = `${todayStr()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    persistNoteDirect('save', note);
  }

  function deleteNote(noteId: string): void {
    if (!ensureWorkspaceWritable()) return;
    notes.value = notes.value.filter((n) => n.id !== noteId);
    if (selectedNoteId.value === noteId) selectedNoteId.value = '';
    persistNoteDirect('delete', noteId);
  }

  function togglePinNote(noteId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const note = notes.value.find((n) => n.id === noteId);
    if (!note) return;
    note.pinned = !note.pinned;
    persistNoteDirect('save', note);
  }

  function convertNoteTextToWorkItem(noteId: string, rawText: string, projectId?: string): WorkItem | null {
    if (!ensureWorkspaceWritable()) return null;
    const clean = rawText.trim();
    if (!clean) return null;
    const note = notes.value.find((n) => n.id === noteId);
    const title = truncateMentionTitle(clean.split('\n')[0], 60);
    const resolvedProjId =
      projectId !== undefined
        ? projectId
        : note && note.projectId !== undefined
          ? note.projectId
          : (activeTab.value.projectId ?? '');
    const item = quickCreateWorkItem(title, '需求', resolvedProjId);
    if (!item) return null;
    item.summary = clean;
    addMentionParticipants(item, extractMentionedPersonIds(clean, people.value));
    item.sources = [
      {
        id: createChildId('SRC'),
        type: '手工记录',
        refId: noteId,
        label: `自由笔记 · ${note?.title || noteId}`,
        quote: clean.slice(0, 180),
      },
    ];
    persist();
    return item;
  }

  function addMeetingMediaFile(meetingId: string, file: Omit<MeetingMediaFile, 'id'>): void {
    if (!ensureWorkspaceWritable()) return;
    const mtg = meetings.value.find((m) => m.id === meetingId);
    if (!mtg) return;
    if (!Array.isArray(mtg.mediaFiles)) mtg.mediaFiles = [];
    mtg.mediaFiles.push({ ...file, id: createChildId('MED') });
    persist();
    pushToast(`已关联会议媒体文件：${file.name}`, 'success');
  }

  function removeMeetingMediaFile(meetingId: string, mediaId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const mtg = meetings.value.find((m) => m.id === meetingId);
    if (!mtg || !Array.isArray(mtg.mediaFiles)) return;
    mtg.mediaFiles = mtg.mediaFiles.filter((m) => m.id !== mediaId);
    persist();
    pushToast('已移除媒体文件关联（不删原文件）', 'info');
  }

  function addContractClause(contractId: string, input: { no: string; title: string }): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct) return false;
    const no = input.no.trim();
    const title = input.title.trim();
    if (!no || !title) return false;
    if (!Array.isArray(ct.clauses)) ct.clauses = [];
    if (ct.clauses.some((c) => c.no.trim() === no)) {
      pushToast(`合同内已存在条款编号「${no}」，请使用唯一编号`, 'warn');
      return false;
    }
    ct.clauses.push({ id: createChildId('CLAUSE'), no, title, linkedItemIds: [] });
    persist();
    pushToast(`已新增合同条款 ${no}`, 'success');
    return true;
  }

  function updateContractClause(contractId: string, clauseIdx: number, patch: { no?: string; title?: string }): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const ct = contracts.value.find((c) => c.id === contractId);
    const cl = ct?.clauses?.[clauseIdx];
    if (!ct || !cl) return false;
    const nextNo = patch.no !== undefined && patch.no.trim() ? patch.no.trim() : cl.no;
    const nextTitle = patch.title !== undefined && patch.title.trim() ? patch.title.trim() : cl.title;
    if (ct.clauses.some((c, i) => i !== clauseIdx && c.no.trim() === nextNo)) {
      pushToast(`合同内已存在条款编号「${nextNo}」，请使用唯一编号`, 'warn');
      return false;
    }
    const prevNo = cl.no.trim();
    cl.no = nextNo;
    cl.title = nextTitle;
    const linkedSet = new Set(cl.linkedItemIds ?? []);
    for (const w of workItems.value) {
      if (
        w.contractRef &&
        w.contractRef.contractId === contractId &&
        (linkedSet.has(w.id) || w.contractRef.clause.trim() === prevNo)
      ) {
        w.contractRef = { ...w.contractRef, clause: cl.no };
      }
    }
    persist();
    pushToast(`已更新合同条款 ${cl.no}`, 'info');
    return true;
  }

  function removeContractClause(contractId: string, clauseIdx: number): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const cl = ct?.clauses?.[clauseIdx];
    if (!ct || !cl) return;
    const removedNo = cl.no.trim();
    const linkedSet = new Set(cl.linkedItemIds ?? []);
    ct.clauses.splice(clauseIdx, 1);
    for (const w of workItems.value) {
      if (
        w.contractRef &&
        w.contractRef.contractId === contractId &&
        (linkedSet.has(w.id) || w.contractRef.clause.trim() === removedNo)
      ) {
        w.contractRef = null;
      }
    }
    persist();
    pushToast(`已删除合同条款 ${removedNo}`, 'info');
  }

  function toggleContractClauseItem(contractId: string, clauseIdx: number, itemId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const cl = ct?.clauses?.[clauseIdx];
    const item = workItems.value.find((w) => w.id === itemId);
    if (!ct || !cl || !item) return;
    if (!Array.isArray(cl.linkedItemIds)) cl.linkedItemIds = [];
    const idx = cl.linkedItemIds.indexOf(itemId);
    if (idx >= 0) {
      cl.linkedItemIds.splice(idx, 1);
      if (item.contractRef && item.contractRef.contractId === contractId && item.contractRef.clause.trim() === cl.no.trim()) {
        item.contractRef = null;
      }
      persist();
      pushToast(`已取消 ${itemId} 与条款 ${cl.no} 的关联`, 'info');
    } else {
      // Remove item from any previously linked clause first so bidirectional ref stays consistent
      for (const otherCt of contracts.value) {
        for (const otherCl of otherCt.clauses ?? []) {
          if (Array.isArray(otherCl.linkedItemIds) && otherCl.linkedItemIds.includes(itemId)) {
            otherCl.linkedItemIds = otherCl.linkedItemIds.filter((id) => id !== itemId);
          }
        }
      }
      cl.linkedItemIds.push(itemId);
      item.contractRef = { contractId: ct.id, version: ct.version || 'v1.0', clause: cl.no };
      if (!item.contractId) item.contractId = ct.id;
      persist();
      pushToast(`已将 ${itemId} 关联至条款 ${cl.no}`, 'success');
    }
  }

  function setWorkItemContractRef(itemId: string, ref: ContractRef | null): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return;

    // Remove from any previous clause linkage
    for (const ct of contracts.value) {
      for (const cl of ct.clauses ?? []) {
        if (Array.isArray(cl.linkedItemIds) && cl.linkedItemIds.includes(itemId)) {
          cl.linkedItemIds = cl.linkedItemIds.filter((id) => id !== itemId);
        }
      }
    }
    if (ref) {
      const targetCt = contracts.value.find((c) => c.id === ref.contractId);
      const targetCl = targetCt?.clauses?.find((c) => c.no.trim() === ref.clause.trim());
      if (!item.contractId && targetCt) item.contractId = targetCt.id;
      item.contractRef = {
        ...ref,
        clause: targetCl ? targetCl.no : ref.clause.trim(),
      };
      if (targetCl) {
        if (!Array.isArray(targetCl.linkedItemIds)) targetCl.linkedItemIds = [];
        if (!targetCl.linkedItemIds.includes(itemId)) targetCl.linkedItemIds.push(itemId);
      }
    } else {
      item.contractRef = null;
    }
    persist();
    pushToast(item.contractRef ? `已关联合同条款 ${item.contractRef.clause}` : `已解除 ${item.id} 的合同条款关联`, 'info');
  }

  function addWorkItemSource(itemId: string, src: Omit<SourceRef, 'id'>): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return;
    const label = src.label.trim();
    const quote = src.quote.trim();
    if (!label && !quote && !src.refId?.trim()) return;
    if (!Array.isArray(item.sources)) item.sources = [];
    if (src.type === '会议关联') {
      const meetingId = src.refId?.trim();
      if (!meetingId || !meetings.value.some((meeting) => meeting.id === meetingId)) {
        pushToast('请选择有效会议', 'warn');
        return;
      }
      if (item.sources.some((source) => source.type === '会议关联' && source.refId === meetingId)) {
        pushToast('该会议已关联', 'info');
        return;
      }
    }
    item.sources.push({
      id: createChildId('SRC'),
      type: src.type,
      refId: src.refId?.trim() || '',
      label: label || src.type,
      quote,
    });
    persist();
    pushToast(`已为 ${item.id} 新增来源依据`, 'success');
  }

  function updateWorkItemSource(itemId: string, sourceIdx: number, src: Omit<SourceRef, 'id'>): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item || !Array.isArray(item.sources) || !item.sources[sourceIdx]) return;
    const label = src.label.trim();
    const quote = src.quote.trim();
    if (!label && !quote && !src.refId?.trim()) return;
    if (src.type === '会议关联') {
      const meetingId = src.refId?.trim();
      if (!meetingId || !meetings.value.some((meeting) => meeting.id === meetingId)) {
        pushToast('请选择有效会议', 'warn');
        return;
      }
      if (item.sources.some((source, index) => index !== sourceIdx && source.type === '会议关联' && source.refId === meetingId)) {
        pushToast('该会议已关联', 'info');
        return;
      }
    }
    item.sources[sourceIdx] = {
      id: item.sources[sourceIdx].id,
      type: src.type,
      refId: src.refId?.trim() || '',
      label: label || src.type,
      quote,
    };
    persist();
    pushToast(`已更新 ${item.id} 的来源依据`, 'info');
  }

  function removeWorkItemSource(itemId: string, sourceIdx: number): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item || !Array.isArray(item.sources) || !item.sources[sourceIdx]) return;
    item.sources.splice(sourceIdx, 1);
    persist();
    pushToast(`已移除 ${item.id} 的该条来源依据`, 'info');
  }

  /** Remove only manually created meeting links, retaining action and quoted-source history. */
  function unlinkManualMeetingItem(itemId: string, meetingIds: string[]): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((entry) => entry.id === itemId);
    if (!item || !meetingIds.length) return;
    const ids = new Set(meetingIds);
    const next = item.sources.filter((source) => source.type !== '会议关联' || !ids.has(source.refId));
    if (next.length === item.sources.length) return;
    item.sources = next;
    persist();
    pushToast('已解除手工关联；会议行动和原文来源仍然保留', 'info');
  }

  function openMeeting(meetingId: string): boolean {
    if (!ensureWorkspaceWritable()) return false;
    const mtg = meetings.value.find((m) => m.id === meetingId);
    if (!mtg) {
      pushToast('未找到对应的会议记录', 'warn');
      return false;
    }
    selectedMeetingId.value = mtg.id;
    navigate('meetings', mtg.projectId || null);
    return true;
  }

  function openNote(noteId: string): boolean {
    const note = notes.value.find((entry) => entry.id === noteId);
    if (!note) {
      pushToast('未找到对应的笔记', 'warn');
      return false;
    }
    selectedNoteId.value = note.id;
    navigate('notes', note.projectId || null);
    return true;
  }

  function addContractTeam(contractId: string, input: { name: string; scope?: string; leadId?: string; memberIds?: string[] }): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct || !input.name.trim()) return;
    if (!Array.isArray(ct.teams)) ct.teams = [];
    const team: ContractTeam = {
      id: createChildId('TEAM'),
      name: input.name.trim(),
      leadId: input.leadId || '',
      memberIds: input.memberIds ?? [],
      scope: input.scope?.trim() || '',
    };
    ct.teams.push(team);
    persist();
    pushToast(`已添加合同工作团队：${team.name}`, 'success');
  }

  function removeContractTeam(contractId: string, teamId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct || !Array.isArray(ct.teams)) return;
    ct.teams = ct.teams.filter((t) => t.id !== teamId);
    persist();
    pushToast('已移除该合同团队', 'info');
  }

  function addContractAttachment(contractId: string, input: { name: string; category: AttachmentCategory; path?: string }): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct || !input.name.trim()) return;
    if (!Array.isArray(ct.attachments)) ct.attachments = [];
    ct.attachments.push({
      id: createChildId('CATT'),
      name: input.name.trim(),
      category: input.category,
      path: input.path,
      verified: false,
      addedAt: todayStr(),
    });
    persist();
    pushToast(`已关联文档：${input.name.trim()}`, 'success');
  }

  function removeContractAttachment(contractId: string, attId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    if (!ct || !Array.isArray(ct.attachments)) return;
    ct.attachments = ct.attachments.filter((a) => a.id !== attId);
    persist();
    pushToast('已移除合同附件关联', 'info');
  }

  function removeInstallmentCondition(contractId: string, installmentId: string, idx: number): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    if (!ins) return;
    ins.conditions.splice(idx, 1);
    persist();
  }

  function removeInstallmentMaterial(contractId: string, installmentId: string, idx: number): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    if (!ins) return;
    ins.applyMaterials.splice(idx, 1);
    persist();
  }

  function removeInstallmentExtraMaterial(contractId: string, installmentId: string, idx: number): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    if (!ins || !Array.isArray(ins.extraMaterials)) return;
    ins.extraMaterials.splice(idx, 1);
    persist();
  }

  function removeInstallmentPayment(contractId: string, installmentId: string, idx: number): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    if (!ct || !ins) return;
    ins.payments.splice(idx, 1);
    let paid = 0;
    for (const s of ct.installments) paid += s.payments.reduce((acc, p) => acc + p.amount, 0);
    ct.paidAmount = paid;
    const stagePaid = ins.payments.reduce((acc, p) => acc + p.amount, 0);
    if (stagePaid === 0) ins.status = ins.conditions.length || ins.applyMaterials.length ? '准备申请中' : '未填写';
    else if (ins.amount !== null && stagePaid >= ins.amount) ins.status = '已结清';
    else ins.status = '部分收付';
    persist();
    pushToast('已删除该笔收付款流水', 'info');
  }

  function addInstallmentAttachment(
    contractId: string,
    installmentId: string,
    input: { name: string; category: AttachmentCategory; path?: string }
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    if (!ins || !input.name.trim()) return;
    if (!Array.isArray(ins.attachments)) ins.attachments = [];
    const att: BatchAttachment = {
      id: createChildId('BATT'),
      name: input.name.trim(),
      category: input.category,
      path: input.path,
      verified: false,
      addedAt: todayStr(),
    };
    ins.attachments.push(att);
    persist();
    pushToast(`已关联批次材料：${att.name}`, 'success');
  }

  function toggleInstallmentAttachmentVerified(contractId: string, installmentId: string, attId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    const att = ins?.attachments?.find((a) => a.id === attId);
    if (!att) return;
    att.verified = !att.verified;
    persist();
  }

  function removeInstallmentAttachment(contractId: string, installmentId: string, attId: string): void {
    if (!ensureWorkspaceWritable()) return;
    const ct = contracts.value.find((c) => c.id === contractId);
    const ins = ct?.installments.find((i) => i.id === installmentId);
    if (!ins || !Array.isArray(ins.attachments)) return;
    ins.attachments = ins.attachments.filter((a) => a.id !== attId);
    persist();
    pushToast('已移除该批次材料关联', 'info');
  }

  // --------------------------------------------------------------------------
  // Global Confirmation Dialog, Milestones, Risks, Config & Monthly Snapshots
  // --------------------------------------------------------------------------
  function openConfirmDialog(dialog: ConfirmDialogState): void {
    confirmDialog.value = dialog;
  }

  function closeConfirmDialog(): void {
    confirmDialog.value = null;
  }

  function confirmActiveDialog(): void {
    const current = confirmDialog.value;
    confirmDialog.value = null;
    if (current?.onConfirm) current.onConfirm();
  }

  function updateWorkItem(
    itemId: string,
    patch: Omit<
      Partial<
        Pick<
          WorkItem,
          | 'title'
          | 'summary'
          | 'type'
          | 'parentId'
          | 'priority'
          | 'ownerId'
          | 'projectId'
          | 'raisedAt'
          | 'raisedPrecision'
          | 'dueDate'
          | 'nextFollowUpAt'
          | 'plannedAt'
          | 'startDate'
          | 'endDate'
          | 'waitingOn'
          | 'nextAction'
          | 'reviewAt'
          | 'estimatedHours'
          | 'linkedItemIds'
          | 'attributionMode'
          | 'contractId'
          | 'contractModuleId'
          | 'contractScope'
          | 'riskFlag'
          | 'riskNote'
          | 'boundFolderPath'
        >
      >,
      'contractScope'
    > & { contractScope?: ContractScope | '' }
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const item = workItems.value.find((w) => w.id === itemId);
    if (!item) return;
    if (patch.priority !== undefined && !isPriorityLevel(patch.priority)) {
      pushToast('请选择有效优先级', 'warn');
      return;
    }
    if (item.recurrence && patch.type !== undefined && patch.type !== '任务') return;

    if (patch.parentId !== undefined) {
      const check = canSetWorkItemParent(workItems.value, itemId, patch.parentId);
      if (!check.ok) {
        pushToast(check.reason || '无法设置该上级需求', 'warn');
        return;
      }
    }

    if (patch.type !== undefined) {
      const nextCanonical: CanonicalWorkItemType = patch.type === '需求' ? '需求' : '任务';
      if (nextCanonical === '任务' && getDirectChildItems(workItems.value, itemId).length > 0) {
        pushToast('该需求包含下级子需求或任务，请先移走或处理下级后再转为任务', 'warn');
        return;
      }
      item.type = nextCanonical;
    }

    if (
      patch.title !== undefined ||
      patch.projectId !== undefined ||
      patch.parentId !== undefined ||
      patch.contractId !== undefined ||
      patch.contractModuleId !== undefined ||
      patch.attributionMode !== undefined
    ) {
      pinMaterializedWorkItemDirs();
    }

    if (patch.parentId !== undefined) {
      item.parentId = patch.parentId ?? null;
    }

    const onlyRaisedMeta =
      (patch.raisedAt !== undefined || patch.raisedPrecision !== undefined) &&
      Object.keys(patch).every((k) => k === 'raisedAt' || k === 'raisedPrecision');
    if (patch.title !== undefined && patch.title.trim()) {
      const rawTitle = patch.title.trim();
      item.title = splitMentionText(rawTitle, people.value).map((part) => part.display || part.text).join('');
      if (item.title !== rawTitle) item.titleMentionText = rawTitle;
      else delete item.titleMentionText;
    }
    if (patch.summary !== undefined) item.summary = patch.summary;
    if (patch.priority !== undefined) item.priority = patch.priority;
    if (patch.ownerId !== undefined) item.ownerId = patch.ownerId;
    if (patch.projectId !== undefined) {
      if (patch.projectId !== item.projectId) {
        const oldProjId = item.projectId;
        const oldProj = getProject(oldProjId);
        const itemByIdBeforeMove = new Map<string, WorkItem>(workItems.value.map((w) => [w.id, w]));
        const curDir = item.boundFolderPath?.trim()
          ? normalizeBoundFolderPath(item.boundFolderPath)
          : normalizeBoundFolderPath(computeExpectedWorkItemRelativeDir(item, itemByIdBeforeMove, contracts.value));
        const inFlight = getInFlightMaterializingDir(item.id);
        const oldBase = oldProj?.rootPath?.trim() ? normalizeBoundFolderPath(oldProj.rootPath.trim()) : '';
        const ownDirHasFiles =
          Boolean(inFlight) || (Boolean(curDir) && hasMaterializedFilesInWorkDir(item, curDir, oldProj?.rootPath));

        if (ownDirHasFiles) {
          if (inFlight) {
            const normInFlight = normalizeBoundFolderPath(inFlight.dir);
            const inFlightRoot = inFlight.rootPath ? normalizeBoundFolderPath(inFlight.rootPath) : oldBase;
            item.boundFolderPath = isLocalAbsolutePath(normInFlight)
              ? normInFlight
              : inFlightRoot
                ? normalizeBoundFolderPath(`${inFlightRoot}/${normInFlight}`)
                : normInFlight;
          } else if (item.boundFolderPath && !isLocalAbsolutePath(item.boundFolderPath) && oldBase) {
            const relClean = normalizeBoundFolderPath(item.boundFolderPath);
            item.boundFolderPath = normalizeBoundFolderPath(`${oldBase}/${relClean}`);
          } else if (!item.boundFolderPath && curDir) {
            item.boundFolderPath = isLocalAbsolutePath(curDir)
              ? curDir
              : oldBase
                ? normalizeBoundFolderPath(`${oldBase}/${curDir}`)
                : curDir;
          }
        }

        const fullAbsDir = curDir
          ? isLocalAbsolutePath(curDir)
            ? curDir
            : oldBase
              ? normalizeBoundFolderPath(`${oldBase}/${curDir}`)
              : ''
          : '';
        const itemFiles = files.value.filter((f) => Array.isArray(f.linkedItems) && f.linkedItems.includes(item.id));
        for (const f of itemFiles) {
          if (f.linkedItems.length !== 1 || f.linkedItems[0] !== item.id) continue;
          const fWorkDir = f.workItemDir ? normalizeBoundFolderPath(f.workItemDir) : '';
          const fRel = f.relativePath ? normalizeBoundFolderPath(f.relativePath) : '';
          const fAbs = f.absolutePath ? normalizeBoundFolderPath(f.absolutePath) : '';
          const inOwnDir =
            Boolean(curDir) &&
            ((fWorkDir && (fWorkDir === curDir || (fullAbsDir && fWorkDir === fullAbsDir))) ||
              (f.projectId === oldProjId && fRel && (fRel === curDir || fRel.startsWith(`${curDir}/`))) ||
              (fullAbsDir && fAbs && (fAbs === fullAbsDir || fAbs.startsWith(`${fullAbsDir}/`))));
          if (inOwnDir) {
            f.projectId = patch.projectId;
          }
        }
      }
      item.projectId = patch.projectId;
      if (patch.projectId && Array.isArray(item.relatedProjectIds)) {
        item.relatedProjectIds = item.relatedProjectIds.filter((id) => id !== patch.projectId);
      }
    }
    if (patch.raisedPrecision !== undefined) item.raisedPrecision = patch.raisedPrecision;
    if (patch.raisedAt !== undefined) item.raisedAt = patch.raisedAt.trim();
    if (patch.dueDate !== undefined) {
      item.dueDate = patch.dueDate.trim();
      if (patch.plannedAt === undefined) item.plannedAt = item.dueDate;
    }
    if (patch.nextFollowUpAt !== undefined) item.nextFollowUpAt = patch.nextFollowUpAt;
    if (patch.plannedAt !== undefined) item.plannedAt = patch.plannedAt;
    if (patch.startDate !== undefined) item.startDate = patch.startDate;
    if (patch.endDate !== undefined) item.endDate = patch.endDate;
    if (patch.waitingOn !== undefined) item.waitingOn = patch.waitingOn.trim() || undefined;
    if (patch.nextAction !== undefined) {
      item.nextAction = patch.nextAction.trim() || undefined;
      if (item.nextAction) registerTemporaryMentions(item.nextAction);
    }
    if (patch.reviewAt !== undefined) item.reviewAt = patch.reviewAt.trim() || undefined;
    // A deliberate change to the attribution replaces the frozen inheritance
    // boundary; moving the item or editing only its scope keeps it intact.
    if (patch.attributionMode !== undefined || patch.contractId !== undefined || patch.contractModuleId !== undefined) {
      delete item.attributionBoundary;
    }
    if (patch.attributionMode === 'unassigned') {
      item.attributionMode = 'unassigned';
      item.contractId = '';
      item.contractModuleId = '';
      if (patch.contractScope === undefined) {
        delete item.contractScope;
      }
    } else if (patch.attributionMode === 'inherit') {
      item.attributionMode = 'inherit';
      item.contractId = '';
      item.contractModuleId = '';
      if (patch.contractScope === undefined) {
        delete item.contractScope;
      }
    } else if (patch.contractModuleId !== undefined) {
      if (patch.contractModuleId) {
        const wasUnlinked = !item.contractModuleId && !item.contractId;
        item.attributionMode = 'custom';
        item.contractModuleId = patch.contractModuleId;
        const lookup = findContractAndModule(
          contracts.value,
          patch.contractId ?? item.contractId,
          patch.contractModuleId
        );
        if (lookup.contract && patch.contractId === undefined) {
          item.contractId = lookup.contract.id;
        }
        if (wasUnlinked && item.contractScope === 'out' && patch.contractScope === undefined) {
          delete item.contractScope;
        }
      } else {
        item.contractModuleId = '';
        if (patch.attributionMode === 'custom') {
          item.attributionMode = 'custom';
        } else {
          item.attributionMode = 'unassigned';
          if (patch.contractId === undefined) item.contractId = '';
        }
      }
      if (patch.contractId !== undefined) item.contractId = patch.contractId;
    } else {
      if (patch.attributionMode === 'custom') {
        item.attributionMode = 'custom';
      }
      if (patch.contractId !== undefined) {
        item.contractId = patch.contractId;
        if (patch.contractId && patch.attributionMode === undefined) {
          item.attributionMode = 'custom';
        } else if (!patch.contractId && !item.contractModuleId && patch.attributionMode === undefined) {
          item.attributionMode = 'unassigned';
        }
      }
    }
    if (patch.contractScope !== undefined) {
      if ((patch.contractScope as string) === '') {
        delete item.contractScope;
      } else if (patch.contractScope === 'in' || patch.contractScope === 'out') {
        item.contractScope = patch.contractScope;
      }
    }
    if (patch.riskFlag !== undefined) item.riskFlag = Boolean(patch.riskFlag);
    if (patch.riskNote !== undefined) item.riskNote = patch.riskNote.trim() || undefined;
    if (patch.boundFolderPath !== undefined) {
      item.boundFolderPath = normalizeBoundFolderPath(patch.boundFolderPath) || undefined;
    }
    if (patch.estimatedHours !== undefined) {
      item.estimatedHours =
        patch.estimatedHours === null || !Number.isFinite(Number(patch.estimatedHours)) || Number(patch.estimatedHours) <= 0
          ? null
          : Number(patch.estimatedHours);
    }
    if (patch.linkedItemIds !== undefined) {
      item.linkedItemIds = [...new Set(patch.linkedItemIds.filter((id) => id && id !== itemId))];
    }

    const itemById = new Map<string, WorkItem>(workItems.value.map((w) => [w.id, w]));
    item.expectedFolderPath = computeExpectedWorkItemRelativeDir(item, itemById, contracts.value);

    if ('projectId' in patch || 'dueDate' in patch || 'title' in patch || 'summary' in patch) {
      if ('title' in patch || 'summary' in patch) {
        syncMentionsForSource({
          text: [item.titleMentionText || item.title, item.summary].filter(Boolean).join('\n'),
          projectId: item.projectId,
          sourceKind: 'item_body',
          sourceRefId: item.id,
          dueDate: item.dueDate ?? '',
          targetItemId: item.id,
        });
      }
      if ('projectId' in patch || 'dueDate' in patch) {
        for (const mtg of meetings.value) {
          for (const c of mtg.candidates ?? []) {
            if (c.targetItemId === item.id) {
              if ('projectId' in patch) c.projectId = item.projectId;
              if ('dueDate' in patch) c.dueDate = item.dueDate || '';
            }
          }
        }
      }
    }

    if (!onlyRaisedMeta) {
      if (patch.priority !== undefined) applyWorkItemPriority(item, patch.priority, todayStr(), itemById, contracts.value);
      else markNonWorklogMove(item, todayStr());
    }
    persist();
    pushToast(`已更新事项 ${item.id}`, 'success');
  }

  function createMilestone(input: {
    projectId: string;
    contractId?: string;
    contractModuleId?: string;
    phase: string;
    title: string;
    targetDate: string;
    ownerId?: string;
    deliverables?: string;
    note?: string;
    status?: MilestoneStatus;
  }): Milestone {
    if (!ensureWorkspaceWritable()) return null as unknown as Milestone;
    if (!isValidMilestoneContractLink(input.projectId, input.contractId, input.contractModuleId)) {
      pushToast('所选合同或功能模块不属于当前项目，未创建里程碑', 'warn');
      return null as unknown as Milestone;
    }
    const ms: Milestone = {
      id: allocateId('MS', milestones.value.map((m) => m.id)),
      projectId: input.projectId,
      ...(input.contractId ? { contractId: input.contractId } : {}),
      ...(input.contractModuleId ? { contractModuleId: input.contractModuleId } : {}),
      phase: input.phase.trim() || '阶段交付',
      title: input.title.trim(),
      targetDate: input.targetDate || todayStr(),
      status: input.status || '未开始',
      ownerId: input.ownerId || 'U-ME',
      deliverables: input.deliverables?.trim() || '',
      note: input.note?.trim() || '',
      createdBy: 'U-ME',
      source: 'manual',
    };
    milestones.value.push(ms);
    milestones.value.sort((a, b) => a.targetDate.localeCompare(b.targetDate));
    persist();
    pushToast(`已新建里程碑 ${ms.id}`, 'success');
    return ms;
  }

  function isValidMilestoneContractLink(projectId: string, contractId?: string, moduleId?: string): boolean {
    if (!contractId) return !moduleId;
    const contract = contracts.value.find((ct) => ct.id === contractId && ct.projectId === projectId);
    return Boolean(contract && (!moduleId || contract.modules?.some((module) => module.id === moduleId)));
  }

  function updateMilestone(
    msId: string,
    patch: Partial<Pick<Milestone, 'phase' | 'title' | 'targetDate' | 'completedDate' | 'status' | 'ownerId' | 'deliverables' | 'fileIds' | 'note' | 'projectId' | 'contractId' | 'contractModuleId'>>
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const ms = milestones.value.find((m) => m.id === msId);
    if (!ms) return;
    const projectId = patch.projectId ?? ms.projectId;
    let contractId = patch.contractId ?? ms.contractId ?? '';
    let moduleId = patch.contractModuleId ?? ms.contractModuleId ?? '';
    if (patch.contractId !== undefined && patch.contractId !== (ms.contractId ?? '') && patch.contractModuleId === undefined) {
      moduleId = '';
    }
    if (patch.projectId !== undefined && patch.projectId !== ms.projectId && patch.contractId === undefined) {
      contractId = '';
      moduleId = '';
    }
    if (!isValidMilestoneContractLink(projectId, contractId, moduleId)) {
      pushToast('所选合同或功能模块不属于当前项目，未修改里程碑', 'warn');
      return;
    }
    const prevStatus = ms.status;
    Object.assign(ms, patch);
    ms.contractId = contractId;
    ms.contractModuleId = moduleId;
    if (prevStatus !== '已完成' && patch.status === '已完成' && patch.completedDate === undefined && !ms.completedDate) {
      ms.completedDate = todayStr();
    } else if (prevStatus === '已完成' && ms.status !== '已完成' && patch.completedDate === undefined) {
      ms.completedDate = undefined;
    }
    milestones.value.sort((a, b) => a.targetDate.localeCompare(b.targetDate));
    persist();
    pushToast(`已更新里程碑 ${ms.id}`, 'info');
  }

  function deleteMilestone(msId: string): void {
    if (!ensureWorkspaceWritable()) return;
    milestones.value = milestones.value.filter((m) => m.id !== msId);
    persist();
    pushToast('已删除里程碑', 'info');
  }

  function createRisk(input: {
    projectId: string;
    kind?: RiskKind;
    title: string;
    level?: PriorityLevel;
    probability?: PriorityLevel;
    ownerId?: string;
    linkedItemId?: string;
    mitigation?: string;
    dueDate?: string;
  }): RiskItem {
    if (!ensureWorkspaceWritable()) return null as unknown as RiskItem;
    const today = todayStr();
    const risk: RiskItem = {
      id: allocateId('RSK', risks.value.map((r) => r.id)),
      projectId: input.projectId,
      kind: input.kind || '风险',
      title: input.title.trim(),
      level: input.level || '中',
      probability: input.probability || '中',
      status: '开放',
      ownerId: input.ownerId || 'U-ME',
      linkedItemId: input.linkedItemId || '',
      mitigation: input.mitigation?.trim() || '',
      dueDate: input.dueDate || '',
      createdAt: today,
      updatedAt: today,
      createdBy: 'U-ME',
      source: 'manual',
    };
    risks.value.unshift(risk);
    if (risk.mitigation.includes('@')) {
      syncMentionsForSource({ text: risk.mitigation, projectId: risk.projectId, sourceKind: 'risk', sourceRefId: risk.id, targetItemId: risk.linkedItemId, dueDate: risk.dueDate });
    }
    persist();
    pushToast(`已登记${risk.kind} ${risk.id}`, 'success');
    return risk;
  }

  function updateRisk(
    riskId: string,
    patch: Partial<Pick<RiskItem, 'kind' | 'title' | 'level' | 'probability' | 'status' | 'ownerId' | 'linkedItemId' | 'mitigation' | 'dueDate' | 'projectId'>>
  ): void {
    if (!ensureWorkspaceWritable()) return;
    const r = risks.value.find((x) => x.id === riskId);
    if (!r) return;
    Object.assign(r, patch);
    if (patch.mitigation !== undefined || patch.projectId !== undefined || patch.linkedItemId !== undefined || patch.dueDate !== undefined) {
      syncMentionsForSource({ text: r.mitigation, projectId: r.projectId, sourceKind: 'risk', sourceRefId: r.id, targetItemId: r.linkedItemId, dueDate: r.dueDate });
    }
    r.updatedAt = todayStr();
    persist();
    pushToast(`已更新 ${r.id}`, 'info');
  }

  function deleteRisk(riskId: string): void {
    if (!ensureWorkspaceWritable()) return;
    risks.value = risks.value.filter((r) => r.id !== riskId);
    persist();
    pushToast('已删除风险/问题记录', 'info');
  }

  function updateWorkspaceConfig(patch: Partial<WorkspaceConfig>): void {
    if (!ensureWorkspaceWritable()) return;
    workspaceConfig.value = {
      ...workspaceConfig.value,
      ...patch,
    };
    persist();
    pushToast('已保存系统业务配置', 'success');
  }

  function resetFolderTemplates(): void {
    if (!ensureWorkspaceWritable()) return;
    workspaceConfig.value.folderTemplates = [...PM_LIFECYCLE_FOLDERS];
    persist();
    pushToast(`已恢复默认 ${PM_LIFECYCLE_FOLDERS.length} 段生命周期目录模板`, 'info');
  }

  function resetDefaultHolidays(): void {
    if (!ensureWorkspaceWritable()) return;
    const defaults = createDefaultWorkspaceConfig().holidays;
    // Merge missing built-in rules without overwriting user's custom rules!
    const next: Record<string, HolidayRule> = { ...workspaceConfig.value.holidays };
    let added = 0;
    for (const [d, rule] of Object.entries(defaults)) {
      if (!Object.prototype.hasOwnProperty.call(next, d)) {
        next[d] = rule;
        added += 1;
      }
    }
    workspaceConfig.value.holidays = next;
    // Only clear deletion tombstones for built-in 2025-2027 defaults; preserve out-of-range (e.g. 2028+) tombstones!
    const defaultKeys = new Set(Object.keys(defaults));
    workspaceConfig.value.deletedHolidayDates = (workspaceConfig.value.deletedHolidayDates ?? []).filter(
      (d) => !defaultKeys.has(d)
    );
    persist();
    pushToast(
      added > 0
        ? `已补齐 ${added} 条 2025-2027 内置法定节假日规则（保留了你的全部自定义规则）`
        : '2025-2027 内置节假日规则已全部就绪（保留了你的自定义规则）',
      'info'
    );
  }

  function setHolidayRule(dateStr: string, rule: HolidayRule | null): void {
    if (!ensureWorkspaceWritable()) return;
    const next = { ...workspaceConfig.value.holidays };
    const deleted = new Set<string>(workspaceConfig.value.deletedHolidayDates ?? []);
    if (!rule) {
      delete next[dateStr];
      deleted.add(dateStr);
    } else {
      next[dateStr] = rule;
      deleted.delete(dateStr);
    }
    workspaceConfig.value.holidays = next;
    workspaceConfig.value.deletedHolidayDates = [...deleted];
    persist();
  }

  function getHolidayRule(dateStr: string): HolidayRule | null {
    const explicit = workspaceConfig.value.holidays[dateStr];
    if (explicit) return explicit;
    if ((workspaceConfig.value.deletedHolidayDates ?? []).includes(dateStr)) return null;
    const m = /^(\d{4})-(\d{2}-\d{2})$/.exec(dateStr);
    if (!m) return null;
    const year = Number(m[1]);
    if (year >= 2025 && year <= 2027) return null;
    const md = m[2];
    if (md === '01-01') return { type: 'holiday', label: '元旦' };
    if (md === '05-01') return { type: 'holiday', label: '劳动节' };
    if (md === '10-01' || md === '10-02' || md === '10-03') return { type: 'holiday', label: '国庆节假期' };
    return null;
  }

  const allWorkCategories = computed<string[]>(() => {
    const base =
      workspaceConfig.value.workCategories && workspaceConfig.value.workCategories.length > 0
        ? workspaceConfig.value.workCategories
        : DEFAULT_WORK_CATEGORIES;
    const set = new Set<string>(base);
    for (const wl of worklogs.value) {
      if (wl.workCategory?.trim()) set.add(wl.workCategory.trim());
    }
    return [...set];
  });

  function saveItemView(view: Omit<SavedItemView, 'id'>): SavedItemView {
    if (!ensureWorkspaceWritable()) return null as unknown as SavedItemView;
    const entry: SavedItemView = {
      ...view,
      id: `VIEW-${Date.now().toString(36)}`,
    };
    const next = [...(workspaceConfig.value.savedItemViews ?? []), entry];
    workspaceConfig.value.savedItemViews = next;
    persist();
    pushToast(`已保存筛选视图「${entry.name}」`, 'success');
    return entry;
  }

  function deleteItemView(viewId: string): void {
    if (!ensureWorkspaceWritable()) return;
    workspaceConfig.value.savedItemViews = (workspaceConfig.value.savedItemViews ?? []).filter((v) => v.id !== viewId);
    persist();
    pushToast('已删除保存的筛选视图', 'info');
  }

  async function initFoldersForProject(rootPath: string): Promise<{ created: string[] } | null> {
    if (!ensureWorkspaceWritable()) return null;
    if (!rootPath) return null;
    if (!window.desktop?.initProjectFolders) {
      pushToast('目录初始化需在 Electron 桌面端写入本地磁盘', 'warn');
      return null;
    }
    const res = await window.desktop.initProjectFolders(rootPath, [...workspaceConfig.value.folderTemplates]);
    return res;
  }


  return {
    inspectorPeopleEpoch,
    inspectorSavedEpoch,
    inspectorDraftFlushEpoch,
    activeWorkspaceNamespace,
    inspectorSavedItem,
    projects,
    people,
    workItems,
    signals,
    meetings,
    files,
    contracts,
    worklogs,
    reportSnapshots,
    notifications,
    notes,
    milestones,
    risks,
    workspaceConfig,
    confirmDialog,
    allProjectRoles,
    allWorkCategories,
    openRiskCount,
    activeMilestoneCount,
    hoursPerDay,
    idSequences,
    isSampleMode,
    workspaceReadBlocked,
    workspaceTransitionLabel,
    saveError,
    protectedSaveConflicts,
    showProtectedSaveConflicts,
    backups,
    pendingRelocation,
    projectScanWarnings,
    theme,
    railCollapsed,
    tabs,
    activeTabId,
    inspector,
    inspectorWidth,
    aiOpen,
    cliOpen,
    notifOpen,
    quickCaptureOpen,
    cmdPaletteOpen,
    newProjectModalOpen,
    terminatingItemId,
    selectedMeetingId,
    meetingOccurrencePreview,
    selectedNoteId,
    selectedContractId,
    storagePath,
    toasts,
    aiHistory,
    cliLines,
    activeTab,
    scopedProject,
    activeProjects,
    archivedProjects,
    activePeople,
    internalActivePeople,
    archivedPeople,
    workspaceRollup,
    analyticsChangeEpoch,
    isAnalyticsSnapshotCurrent,
    getPersistedWorkspaceVersion,
    computeScopedRollup,
    pinnedProjects,
    recommendedProjects,
    unreadNotificationCount,
    meetingLeftoverCount,
    brokenFileCount,
    hydrate,
    retrySyncOrHydrate,
    flushPendingPersistence,
    hasUnsavedLocalChanges,
    enterSampleWorkspace,
    exitSampleWorkspace,
    supplementSampleTimeline,
    clearToEmptyWorkspace,
    loadSampleWorkspace,
    resetDemoData,
    exportBackup,
    migrateDatabaseDirectory,
    switchHomeDirectory,
    importDatabase,
    searchFts,
    getAnalyticsSummary,
    setHoursPerDay,
    getProject,
    getPerson,
    getStatusMeta,
    getScopedItems,
    getAttentionItems,
    getCurrentWeekWorklogs,
    getProjectLoggedHours,
    getProjectUsedDays,
    hoursToManDays,
    isMeetingCandidateUnresolved,
    pushToast,
    markAllNotificationsRead,
    clearNotifications,
    onQuickCreateIdRemap,
    onBeforeNoteIdRemap,
    navigate,
    openInNewTab,
    selectTab,
    closeTab,
    openInspector,
    closeInspector,
    toggleTheme,
    createProject,
    updateProject,
    archiveProject,
    restoreProject,
    deleteProject,
    addProjectMember,
    removeProjectMember,
    createPerson,
    updatePerson,
    archivePerson,
    restorePerson,
    deletePerson,
    toggleWorkItemParticipant,
    addWorkItemAssignment,
    updateWorkItemAssignmentStatus,
    updateWorkItemAssignmentDueDate,
    removeWorkItemAssignment,
    updateWorkItemDevStage,
    toggleWorkItemRelatedProject,
    createMeeting,
    openMeetingOccurrence,
    materializeMeetingOccurrence,
    actOnMeetingOccurrence,
    updateMeeting,
    addTemporaryMeetingAttendee,
    deleteMeeting,
    syncMeetingMentions,
    addMeetingCandidate,
    updateMeetingCandidate,
    updateMeetingCandidateProject,
    removeMeetingCandidate,
    resumeDeletedMeetingCandidate,
    isDeletedMeetingCandidateBeingHandled,
    addMeetingMediaFile,
    removeMeetingMediaFile,
    createNote,
    createReport,
    updateReport,
    deleteReport,
    updateNote,
    deleteNote,
    togglePinNote,
    convertNoteTextToWorkItem,
    createContract,
    updateContract,
    deleteContract,
    addContractModule,
    updateContractModule,
    deleteContractModule,
    importContractModuleDrafts,
    importContractModulesBatch,
    exportContractModulesCsvText,
    addContractClause,
    updateContractClause,
    removeContractClause,
    toggleContractClauseItem,
    setWorkItemContractRef,
    addWorkItemSource,
    updateWorkItemSource,
    removeWorkItemSource,
    unlinkManualMeetingItem,
    openMeeting,
    openNote,
    currentDate,
    refreshCurrentDate,
    getItemEffectiveLastMovedAt,
    getItemStaleDays,
    getItemLatestEffectiveActivity,
    addContractTeam,
    removeContractTeam,
    addContractAttachment,
    removeContractAttachment,
    addContractInstallment,
    deleteContractInstallment,
    addInstallmentMaterial,
    removeInstallmentCondition,
    removeInstallmentMaterial,
    removeInstallmentExtraMaterial,
    toggleInstallmentExtraMaterial,
    recordInstallmentPayment,
    removeInstallmentPayment,
    addInstallmentAttachment,
    toggleInstallmentAttachmentVerified,
    removeInstallmentAttachment,
    checkProjectFilePaths,
    relocateProjectRoot,
    applyRelocationCandidate,
    batchRelocateSubfolder,
    moveOrRenameFile,
    toggleWorkItemFileLink,
    unlinkFileRef,
    trashFileAndUnlink,
    syncProjectFilesFromDisk,
    togglePinProject,
    togglePinWorkItem,
    prepareWorkItemDeletion,
    deleteWorkItem,
    createWorkItem,
    createRecurringTask,
    updateRecurringTask,
    recordRecurringCompletion,
    quickCreateWorkItem,
    setWorkItemParent,
    convertWorkItemType,
    getWorkItemExpectedDir,
    bindWorkItemFolder,
    pasteScreenshotToWorkItem,
    attachDroppedFileToWorkItem,
    migrateWorkItemDirectory,
    updateWorkItemStatus,
    confirmTerminateWorkItem,
    addWorkItemActivity,
    appendWorkItemProgress,
    completeWorkItemFollowUp,
    toggleWorkItemAction,
    addSignal,
    updatePendingSignal,
    updatePendingQuickCaptureItem,
    discardPendingQuickCapture,
    convertSignalToWorkItem,
    promoteSignalToWorkItem,
    appendSignalToExistingItem,
    dropSignal,
    confirmMeetingCandidate,
    addLocalFileReference,
    relinkFile,
    archiveUnsortedFile,
    mergeScannedDiskFiles,
    toggleInstallmentCondition,
    toggleInstallmentMaterial,
    addWorklog,
    updateWorklog,
    deleteWorklog,
    freezeWeeklySnapshot,
    freezeMonthlySnapshot,
    openConfirmDialog,
    closeConfirmDialog,
    confirmActiveDialog,
    updateWorkItem,
    createMilestone,
    updateMilestone,
    deleteMilestone,
    createRisk,
    updateRisk,
    deleteRisk,
    updateWorkspaceConfig,
    saveItemView,
    deleteItemView,
    resetFolderTemplates,
    resetDefaultHolidays,
    setHolidayRule,
    getHolidayRule,
    initFoldersForProject,
    askAi,
    runCliCommand,
    isDateInWeek,
    getWeekRange,
    PM_TODAY,
  };
});
