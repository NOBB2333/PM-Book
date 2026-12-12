'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDatabase, readWorkspaceFromDb, saveWorkspaceSafe, writeWorkspaceToDb } = require('../build/dist-electron/db.js');

test('getLatestEffectiveActivity & resolveDisplayProgress exclude future/planned entries and prioritize substantive progress', async () => {
  const { getLatestEffectiveActivity, resolveDisplayProgress } = await import('../packages/core/src/itemActivity.ts');
  const worklogs = new Map([
    ['WL-PLAN', { entryType: 'planned', date: '2026-12-12' }],
    ['WL-ACTUAL', { entryType: 'actual', date: '2026-12-10' }],
  ]);

  const item = {
    activities: [
      { id: 'ACT-FUT', date: '2026-12-20', actor: '我', kind: 'progress', text: '未来计划推进' },
      { id: 'ACT-PLAN', date: '2026-12-12', actor: '我', kind: 'progress', text: '计划工时记录', worklogId: 'WL-PLAN' },
      { id: 'ACT-STATUS', date: '2026-12-11', actor: '我', kind: 'status', text: '状态变更：进行中 -> 待反馈' },
      { id: 'ACT-WORK', date: '2026-12-10', actor: '我', kind: 'progress', text: '已完成三方接口核对', worklogId: 'WL-ACTUAL' },
      { id: 'ACT-CREATE', date: '2026-12-01', actor: '我', kind: 'created', text: '创建事项' },
    ],
  };

  const latest = getLatestEffectiveActivity(item, '2026-12-12', worklogs);
  assert.ok(latest);
  assert.equal(latest.date, '2026-12-11');
  assert.equal(latest.isStatusOnly, true);
  assert.ok(latest.latestProgress);
  assert.equal(latest.latestProgress.date, '2026-12-10');
  assert.equal(latest.latestProgress.text, '已完成三方接口核对');

  const preferred = resolveDisplayProgress(latest, { allowStatusFallback: true });
  assert.equal(preferred.date, '2026-12-10');
  assert.equal(preferred.text, '已完成三方接口核对');
  assert.equal(preferred.isStatusOnly, false);

  const sameDay = {
    activities: [
      { id: 'ACT-S', date: '2026-12-12', actor: '我', kind: 'status', text: '状态变更：未开始 -> 进行中' },
      { id: 'ACT-P', date: '2026-12-12', actor: '我', kind: 'progress', text: '当天实操推进' },
    ],
  };
  const sameDayLatest = getLatestEffectiveActivity(sameDay, '2026-12-12', worklogs);
  assert.equal(sameDayLatest.text, '当天实操推进');
  assert.equal(sameDayLatest.isStatusOnly, false);

  const statusOnly = {
    activities: [{ id: 'ACT-ONLY', date: '2026-12-09', actor: '我', kind: 'status', text: '状态变更：未开始 -> 进行中' }],
  };
  const statusLatest = getLatestEffectiveActivity(statusOnly, '2026-12-12', worklogs);
  assert.equal(resolveDisplayProgress(statusLatest, { allowStatusFallback: false }), null);
  assert.equal(resolveDisplayProgress(statusLatest, { allowStatusFallback: true }).text, '状态变更：未开始 -> 进行中');
});

test('9-column ItemsView reminder lifecycle & Calendar/Worklogs/Cockpit cross-view progress sync', async () => {
  const previousTz = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmbook-items-9col-'));
  const dbPath = path.join(dir, 'workspace.db');
  const db = openDatabase(dbPath);
  const { Window } = await import('happy-dom');
  const browser = new Window({ url: 'http://localhost/' });
  const globals = ['window', 'document', 'Document', 'ShadowRoot', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'localStorage', 'getComputedStyle'];
  const previous = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? browser : browser[key] });
  globalThis.window.desktop = {
    loadWorkspace: async () => ({ ok: true, data: readWorkspaceFromDb(db) }),
    saveWorkspace: async (payload, opts) => {
      const res = saveWorkspaceSafe(db, payload, {
        baseRevision: opts?.baseRevision,
        baseSnapshot: opts?.baseSnapshot,
        expectedWorkspaceUid: opts?.expectedWorkspaceUid,
      });
      return { ok: true, ...res, savedAt: new Date().toISOString() };
    },
  };

  let server; let app; let store;
  try {
    const { parse, compileScript, compileTemplate } = require('vue/compiler-sfc');
    const ts = require('typescript');
    const vue = await import('vue');
    const { createPinia, setActivePinia } = await import('pinia');
    const { createServer } = await import('vite');
    server = await createServer({ configFile: path.resolve('vite.config.ts'), cacheDir: path.join(dir, 'vite'), server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'silent' });
    const load = async (file) => {
      const descriptor = parse(fs.readFileSync(path.resolve(file), 'utf8')).descriptor;
      const bindings = compileScript(descriptor, { id: file }).bindings;
      const compiled = compileTemplate({ source: descriptor.template.content, filename: file, id: file, compilerOptions: { mode: 'function', bindingMetadata: bindings } });
      assert.deepEqual(compiled.errors, []);
      const component = (await server.ssrLoadModule(`/${file}`)).default;
      component.render = new Function('Vue', ts.transpileModule(compiled.code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(vue);
      return component;
    };

    for (const dep of [
      'src/components/MentionEditor.vue',
      'src/components/MentionText.vue',
      'src/components/RecurringOccurrenceInput.vue',
      'src/components/RecurringTaskModal.vue',
    ]) await load(dep);

    const ItemsView = await load('src/views/ItemsView.vue');
    const CalendarView = await load('src/views/CalendarView.vue');
    const WorklogsView = await load('src/views/WorklogsView.vue');
    const CockpitView = await load('src/views/CockpitView.vue');

    const { createSeedWorkspace } = await server.ssrLoadModule('/src/data/seed.ts');
    const { usePmBookStore } = await server.ssrLoadModule('/src/stores/pmbook.ts');
    const seed = JSON.parse(JSON.stringify(createSeedWorkspace()));
    seed.workspaceUid = 'ws-9col-sync';
    const today = '2026-12-13';
    seed.notes = [];
    seed.mentionTodos = [];
    seed.risks = [];
    seed.milestones = [];
    seed.workItems = [
      {
        id: 'WI-001', projectId: 'P-001', relatedProjectIds: [], type: '需求', parentId: null,
        title: '商品标准化建设', status: '进行中', priority: '高', ownerId: 'U-ME',
        participantIds: ['U-01'], assignments: [], raisedAt: '2026-11-28', raisedPrecision: 'day',
        dueDate: '2026-12-20', plannedAt: '2026-12-20', startDate: '2026-12-01', endDate: '2026-12-20',
        lastMovedAt: '2026-12-13', nonWorklogMovedAt: '2026-12-13',
        nextFollowUpAt: '2026-12-13', nextAction: '找 @李薇(U-01) 确认报价清单',
        contractRef: null, riskFlag: false, summary: '静态背景摘要', sources: [], actions: [],
        activities: [
          { id: 'ACT-FUT', date: '2026-12-22', actor: '我自己', kind: 'progress', text: '未来计划不该提前曝光' },
          { id: 'ACT-PLAN', date: '2026-12-13', actor: '我自己', kind: 'progress', text: '计划工时占用', worklogId: 'WL-PLAN' },
          { id: 'ACT-TODAY', date: '2026-12-13', actor: '我自己', kind: 'progress', text: '今天推进了商品字段核对' },
        ],
        fileIds: [],
      },
      {
        id: 'WI-002', projectId: 'P-001', relatedProjectIds: [], type: '任务', parentId: 'WI-001',
        title: '白名单终审阻塞项', status: '已阻塞', priority: '高', ownerId: 'U-ME',
        participantIds: [], assignments: [], raisedAt: '2026-11-20', raisedPrecision: 'day',
        dueDate: '2026-12-13', plannedAt: '2026-12-13',
        lastMovedAt: '2026-11-25', nonWorklogMovedAt: '2026-11-25',
        nextFollowUpAt: '2026-12-10', nextAction: '催安全部审批白名单',
        contractRef: null, riskFlag: true, summary: '白名单背景', sources: [], actions: [],
        activities: [
          { id: 'ACT-STATUS', date: '2026-11-25', actor: '我自己', kind: 'status', text: '状态变更：进行中 -> 已阻塞' },
          { id: 'ACT-REAL', date: '2026-11-24', actor: '我自己', kind: 'progress', text: '已提交白名单申请材料' },
        ],
        fileIds: [],
      },
      {
        id: 'WI-003', projectId: 'P-001', relatedProjectIds: [], type: '任务', parentId: null,
        title: '今日到期待办事项', status: '进行中', priority: '高', ownerId: 'U-ME',
        participantIds: [], assignments: [], raisedAt: '2026-11-15', raisedPrecision: 'day',
        dueDate: '', plannedAt: '',
        lastMovedAt: '2026-11-18', nonWorklogMovedAt: '2026-11-18',
        nextFollowUpAt: '2026-12-13', nextAction: '盯 @李薇(U-01) 回传合同盖章版',
        contractRef: null, riskFlag: false, summary: '盖章背景', sources: [], actions: [],
        activities: [
          { id: 'ACT-003', date: '2026-11-18', actor: '我自己', kind: 'progress', text: '已发出合同电子版' },
        ],
        fileIds: [],
      },
      {
        id: 'WI-REC', projectId: 'P-001', relatedProjectIds: [], type: '任务', parentId: null,
        title: '每周运营例行报告', status: '进行中', priority: '中', ownerId: 'U-ME',
        recurrence: { frequency: 'weekly', startDate: '2026-12-01' }, recurringCompletions: [],
        participantIds: [], assignments: [], raisedAt: '2026-12-01', raisedPrecision: 'day',
        dueDate: '', plannedAt: '', lastMovedAt: '2026-12-12', nextFollowUpAt: '',
        contractRef: null, summary: '', sources: [], actions: [],
        activities: [{ id: 'ACT-REC', date: '2026-12-12', actor: '我自己', kind: 'progress', text: '完成上期周报核验' }],
        fileIds: [],
      },
    ];
    seed.worklogs = [
      { id: 'WL-PLAN', date: '2026-12-13', personId: 'U-ME', projectId: 'P-001', itemId: 'WI-001', entryType: 'planned', hours: 2, note: '计划占用' },
      { id: 'WL-ACT', date: '2026-12-13', personId: 'U-ME', projectId: 'P-001', itemId: 'WI-002', entryType: 'actual', hours: 1.5, note: '核查白名单工单' },
    ];
    seed.meetings = [
      { id: 'MTG-SGL', projectId: 'P-001', relatedProjectIds: [], title: '项目对齐单次会', summary: '对齐下周排期', date: '2026-12-15 10:00', attendees: ['U-ME'], mediaFiles: [], notesHtml: [], candidates: [] },
    ];
    writeWorkspaceToDb(db, seed);

    const pinia = createPinia(); setActivePinia(pinia); store = usePmBookStore();
    assert.equal(await store.hydrate(), true);
    store.currentDate = today;

    const root = browser.document.createElement('div'); browser.document.body.append(root);
    const flush = async () => { await vue.nextTick(); await vue.nextTick(); };
    const mount = async (Comp) => {
      app?.unmount(); root.replaceChildren();
      app = vue.createApp(Comp); app.use(pinia); app.provide(vue.ssrContextKey, { modules: new Set() }); app.mount(root);
      await flush();
    };

    // 1. ItemsView: 9-column check across all row types + reminder edit + reminder complete
    await mount(ItemsView);
    const ths = [...root.querySelectorAll('table.dense-table thead th')].map((th) => th.textContent.trim());
    assert.deepEqual(ths, ['编号', '需求 / 任务名称与模块关联', '类型', '状态 / 周期', '负责人 / 分工', '提醒待办', '最近推进 / 停滞', '截止时间 / 频率', '投入工时']);

    // Expand recurring group & tree parents so all 9-cell rows (including children) are mounted and verified
    const expandAllBtn = [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === '全部展开');
    if (expandAllBtn) { expandAllBtn.click(); await flush(); }
    const recBtn = root.querySelector('tr.recurring-group-heading button');
    if (recBtn && recBtn.getAttribute('aria-expanded') === 'false') { recBtn.click(); await flush(); }
    for (const tr of root.querySelectorAll('table.dense-table tbody tr')) {
      const cells = [...tr.children];
      const totalSpan = cells.reduce((sum, td) => sum + Number(td.getAttribute('colspan') || 1), 0);
      assert.equal(totalSpan, 9, `row should span 9 columns: ${tr.textContent.slice(0, 60)}`);
    }

    const wi1Row = [...root.querySelectorAll('table.dense-table tbody tr')].find((tr) => tr.textContent.includes('WI-001'));
    assert.ok(wi1Row);
    assert.match(wi1Row.textContent, /找 @李薇 确认报价清单/);
    assert.match(wi1Row.textContent, /今天推进了商品字段核对/);
    assert.doesNotMatch(wi1Row.textContent, /未来计划不该提前曝光/);
    assert.doesNotMatch(wi1Row.textContent, /计划工时占用/);

    // WI-002 status changed on 11-25, substantive progress on 11-24 -> shows substantive progress
    const wi2Row = [...root.querySelectorAll('table.dense-table tbody tr')].find((tr) => tr.textContent.includes('WI-002'));
    assert.match(wi2Row.textContent, /已提交白名单申请材料/);
    assert.match(wi2Row.textContent, /18天未动/);

    // Edit reminder modal: backdrop click must NOT close & lose edits; Save persists to SQLite
    wi2Row.querySelector('td.col-reminder').click(); await flush();
    const editModal = root.querySelector('.modal-backdrop');
    assert.ok(editModal);
    const dateInput = editModal.querySelector('input[type="date"]');
    dateInput.value = '2026-12-16'; dateInput.dispatchEvent(new browser.Event('input', { bubbles: true }));
    const actionEditor = editModal.querySelector('textarea');
    actionEditor.value = '周三重新找安全部核对'; actionEditor.dispatchEvent(new browser.Event('input', { bubbles: true }));
    await flush();
    editModal.click(); await flush();
    assert.ok(root.querySelector('.modal-backdrop'), 'outside backdrop click must not lose edited reminder');
    editModal.querySelector('button[type="submit"]').click(); await flush();
    assert.equal(root.querySelector('.modal-backdrop'), null);
    assert.equal(await store.flushPendingPersistence(), true);
    const afterEditDb = readWorkspaceFromDb(db).workItems.find((w) => w.id === 'WI-002');
    assert.equal(afterEditDb.nextFollowUpAt, '2026-12-16');
    assert.equal(afterEditDb.nextAction, '周三重新找安全部核对');

    // Complete reminder on WI-001 -> clears reminder + records today's progress to SQLite
    const wi1DoneBtn = wi1Row.querySelector('.reminder-done-btn');
    assert.ok(wi1DoneBtn);
    wi1DoneBtn.click(); await flush();
    const completeModal = root.querySelector('.modal-backdrop');
    assert.ok(completeModal);
    const completeInput = completeModal.querySelector('textarea');
    completeInput.value = '已与李薇确认报价明细'; completeInput.dispatchEvent(new browser.Event('input', { bubbles: true }));
    await flush();
    completeModal.querySelector('button[type="submit"]').click(); await flush();
    assert.equal(await store.flushPendingPersistence(), true);
    const afterCompleteDb = readWorkspaceFromDb(db).workItems.find((w) => w.id === 'WI-001');
    assert.equal(afterCompleteDb.nextFollowUpAt, '');
    assert.equal(afterCompleteDb.nextAction, undefined);
    assert.equal(afterCompleteDb.activities[0].text, '已与李薇确认报价明细');

    // 2. CalendarView: non-worklog activities on 2026-12-13, followup action text, latest progress on due/scheduled items
    await mount(CalendarView);
    const calText = root.textContent;
    assert.match(calText, /当日跟进提醒/);
    assert.match(calText, /提醒：盯 @李薇 回传合同盖章版/);
    assert.match(calText, /当日事项推进记录/);
    assert.match(calText, /已与李薇确认报价明细/);
    assert.doesNotMatch(calText, /计划工时占用/);
    assert.doesNotMatch(calText, /未来计划不该提前曝光/);
    assert.match(calText, /最新 12-13：已与李薇确认报价明细/);

    // 3. WorklogsView: item title next to ID + contextual recent progress hint
    await mount(WorklogsView);
    assert.match(root.textContent, /白名单终审阻塞项/);
    const targetSelect = root.querySelector('[aria-label="关联事项或会议"]');
    targetSelect.value = 'WI-001';
    targetSelect.dispatchEvent(new browser.Event('change', { bubbles: true }));
    await flush();
    assert.match(root.textContent, /最近推进（12-13）：已与李薇确认报价明细/);

    // 4. CockpitView: Attention Radar shows due reminder for WI-003 and recent progress for WI-002
    await mount(CockpitView);
    const cockpitText = root.textContent;
    assert.match(cockpitText, /注意力雷达/);
    assert.match(cockpitText, /待办提醒（12-13）：盯 @李薇 回传合同盖章版/);
    assert.match(cockpitText, /最近推进（11-24）：已提交白名单申请材料/);
  } finally {
    app?.unmount();
    if (store) { await store.flushPendingPersistence(); store.$dispose(); }
    if (server) await server.close();
    await browser.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    delete globalThis.window?.desktop;
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
