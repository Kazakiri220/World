const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function loadModule(sandbox, relPath) {
  const code = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  vm.runInContext(code, sandbox, { filename: relPath });
}

function createFakeTimerHarness() {
  let nextId = 1;
  const timers = new Map();
  return {
    timers,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { id, fn, delay: Number(delay) || 0 });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    flushAll() {
      const items = [...timers.values()];
      timers.clear();
      for (const item of items) item.fn();
      return items.length;
    }
  };
}

function createStorageSandbox(extra = {}) {
  const storeMap = new Map();
  const timerHarness = createFakeTimerHarness();
  const windowObj = {
    WORLD_ENGINE_STORE: {
      getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => storeMap.set(k, String(v)),
      removeItem: (k) => storeMap.delete(k)
    },
    setTimeout: timerHarness.setTimeout,
    clearTimeout: timerHarness.clearTimeout,
    ...(extra.window || {})
  };
  const sandbox = {
    window: windowObj,
    globalThis: windowObj,
    AbortController,
    TextDecoder,
    ReadableStream,
    console,
    setTimeout: timerHarness.setTimeout,
    clearTimeout: timerHarness.clearTimeout,
    ...extra.globals
  };
  windowObj.window = windowObj;
  sandbox.self = windowObj;
  vm.createContext(sandbox);
  return { sandbox, windowObj, storeMap, timerHarness };
}

async function testApiDefaultsAndStream() {
  const requests = [];
  const { sandbox, windowObj, storeMap } = createStorageSandbox({
    globals: {
      SillyTavern: { getContext: () => ({ extensionSettings: {} }) },
      fetch: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : {};
        requests.push({ url, body });
        if (body.stream) {
          const sseText = 'data: {"choices":[{"delta":{"content":"{\\"ok\\":1}"}}]}\n\ndata: [DONE]\n\n';
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'text/event-stream' },
            async text() {
              return sseText;
            }
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          async text() {
            return JSON.stringify({ choices: [{ message: { content: '{"ok":2}' } }] });
          }
        };
      }
    }
  });

  loadModule(sandbox, 'world-engine-api.js');
  loadModule(sandbox, 'memory-engine-settings.js');

  const api = windowObj.WORLD_ENGINE_API;
  const memSettings = windowObj.MEMORY_ENGINE_SETTINGS;

  // 1. Default maxTokens=8192, apiStream=false, autoEvolveDelayMs=1500
  const defaults = api.getSettings(true);
  assert.strictEqual(defaults.maxTokens, 8192);
  assert.strictEqual(defaults.apiStream, false);
  assert.strictEqual(defaults.autoEvolveDelayMs, 1500);

  const memDefaults = memSettings.getSettings(true);
  assert.strictEqual(memDefaults.maxTokens, 8192);
  assert.strictEqual(memDefaults.apiStream, false);

  // 2. Saved 4096 is NOT overwritten to 65000, and 0 is preserved
  storeMap.set('world_engine_settings', JSON.stringify({ maxTokens: 4096, apiUrl: '', apiKey: '', model: 'm' }));
  assert.strictEqual(api.getSettings(true).maxTokens, 4096);
  assert.strictEqual(api.isConnectionConfigured(), false);

  storeMap.set('world_engine_settings', JSON.stringify({ maxTokens: 0, connectionMode: 'direct', apiUrl: 'https://api.example.com/v1', apiKey: 'sk-test', model: 'm', apiStream: true }));
  const zeroSettings = api.getSettings(true);
  assert.strictEqual(zeroSettings.maxTokens, 0);
  assert.strictEqual(zeroSettings.apiStream, true);
  assert.strictEqual(api.isConnectionConfigured(), true);

  storeMap.set('memory_engine_settings', JSON.stringify({ maxTokens: 4096 }));
  assert.strictEqual(memSettings.getSettings(true).maxTokens, 4096);
  storeMap.set('memory_engine_settings', JSON.stringify({ maxTokens: 0 }));
  assert.strictEqual(memSettings.getSettings(true).maxTokens, 0);

  // 3. maxTokens=0 omits max_tokens; apiStream=true uses stream:true and parses SSE
  const res = await api.callApi('prompt text');
  assert.strictEqual(res, '{"ok":1}');
  const lastReq = requests.at(-1);
  assert.strictEqual(lastReq.body.stream, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(lastReq.body, 'max_tokens'), false);
}

async function testWorldIsolationAndDeferral() {
  let saveStateCalls = 0;
  let promptCalls = [];
  let apiCalls = 0;
  let memPrepareCalls = 0;
  let configured = true;
  let stopButtonVisible = false;
  const eventHandlers = new Map();
  let state = { round: 0, history: [], events: [], factions: [], npcs: {}, locations: {} };

  const stContext = {
    chat: [
      { is_user: true, mes: 'hello' },
      { is_user: false, mes: 'world reply' }
    ],
    eventSource: {
      on(ev, fn) {
        if (!eventHandlers.has(ev)) eventHandlers.set(ev, []);
        eventHandlers.get(ev).push(fn);
      }
    },
    event_types: {
      CHAT_CHANGED: 'CHAT_CHANGED',
      CHAT_LOADED: 'chat_loaded',
      MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
      GENERATION_ENDED: 'GENERATION_ENDED',
      GENERATION_STARTED: 'GENERATION_STARTED',
      MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      MESSAGE_DELETED: 'MESSAGE_DELETED',
      MESSAGE_EDITED: 'MESSAGE_EDITED'
    },
    setExtensionPrompt(key, val) {
      promptCalls.push({ key, val });
    }
  };

  const { sandbox, windowObj, timerHarness } = createStorageSandbox({
    globals: {
      document: {
        readyState: 'complete',
        getElementsByTagName: () => [],
        createElement: () => ({}),
        head: {
          appendChild(s) {
            if (s.onload) Promise.resolve().then(() => s.onload());
          }
        },
        getElementById(id) {
          if (id === 'mes_stop') return { offsetParent: stopButtonVisible ? {} : null };
          return null;
        }
      },
      setInterval: () => 0,
      clearInterval: () => {},
      fetch: async () => ({ ok: false }),
      SillyTavern: {
        getContext: () => stContext
      }
    },
    window: {
      fetch: async () => ({ ok: false }),
      WORLD_ENGINE_STORE: {
        hydrate: async () => {},
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {}
      },
      WORLD_ENGINE_CORE: {
        isInitialized: () => true,
        loadState: () => state,
        saveState: () => { saveStateCalls++; },
        normalizeState: (s) => s,
        getChatId: () => 'chat-1',
        getChatLayer: () => 2,
        hasState: () => true,
        restoreCheckpoint: () => null,
        saveCheckpoint: () => {},
        clearCheckpoint: () => {}
      },
      WORLD_ENGINE_API: {
        callApi: async () => '{}',
        getSettings: () => ({
          engineEnabled: true,
          injectEnabled: true,
          evolveMode: 'auto',
          evolveEveryX: 1,
          evolveReadRounds: 1,
          autoEvolveDelayMs: 4200,
          firstLayerIsAiOpening: false,
          displayMode: 'mask'
        }),
        isConnectionConfigured: () => configured
      },
      WORLD_ENGINE_WORLDBOOK: { buildPromptSection: () => '' },
      WORLD_ENGINE_CHATCACHE: { init: () => {} },
      WORLD_ENGINE_INJECT_INSPECTOR: { init: () => {} },
      WORLD_ENGINE_TIME: { normalizeState: (s) => s, apply: () => {}, finalizeResult: () => {}, format: () => '' },
      WORLD_ENGINE_PRESET: { getActivePreset: () => null },
      WORLD_ENGINE_RULES: { loadRules: async () => ({ count: 12 }) },
      WORLD_ENGINE_LEDGER: { recordChanges: () => {} },
      WORLD_ENGINE_INJECT: {
        buildContext: () => 'INJECTED_WORLD_CTX'
      },
      WORLD_ENGINE_EVOLUTION: {
        isRunning: () => false,
        abort: () => {},
        evolve: async () => { apiCalls++; return { changed: false }; }
      },
      WORLD_ENGINE_HISTORY: {
        init: () => {},
        sync: () => {},
        markPending: () => {},
        onStateSaved: () => {},
        isBlocked: () => false
      },
      WORLD_ENGINE_UI: { buildPanel: () => {}, buildInputButton: () => {}, refresh: () => {} },
      MEMORY_ENGINE: {
        init: () => {},
        prepareHistoryForGeneration: async () => { memPrepareCalls++; }
      }
    }
  });

  loadModule(sandbox, 'world-engine-diag.js');
  loadModule(sandbox, 'world-engine.js');
  for (let i = 0; i < 200 && !windowObj.WORLD_ENGINE; i++) await Promise.resolve();

  // Startup applyInjection must NOT saveState
  assert.strictEqual(saveStateCalls, 0);
  promptCalls.length = 0;

  // 1. Interceptor skips quiet / impersonate
  await windowObj.worldEngineMemoryGenerateInterceptor([], 4096, () => {}, 'quiet');
  await windowObj.worldEngineMemoryGenerateInterceptor([], 4096, () => {}, 'impersonate');
  assert.strictEqual(memPrepareCalls, 0);
  assert.strictEqual(promptCalls.length, 0);

  // 2. GENERATION_STARTED skips quiet / impersonate / dryRun
  const genStarted = eventHandlers.get('GENERATION_STARTED') || [];
  assert.ok(genStarted.length > 0);
  for (const fn of genStarted) {
    fn('quiet', {}, false);
    fn('impersonate', {}, false);
    fn('normal', {}, true);
  }
  assert.strictEqual(promptCalls.length, 0);
  assert.strictEqual(saveStateCalls, 0);

  // 3. Normal GENERATION_STARTED calls applyInjection without core.saveState()
  for (const fn of genStarted) fn('normal', {}, false);
  assert.strictEqual(promptCalls.length, 1);
  assert.strictEqual(saveStateCalls, 0);
  assert.ok(windowObj.WORLD_ENGINE.getLastInjection());

  // 4. GENERATION_ENDED schedules using autoEvolveDelayMs=4200 and defers while #mes_stop is visible
  const genEnded = eventHandlers.get('GENERATION_ENDED') || [];
  assert.ok(genEnded.length > 0);
  for (const fn of genEnded) fn(1);
  assert.strictEqual(timerHarness.timers.size, 1);
  const firstTimer = [...timerHarness.timers.values()][0];
  assert.strictEqual(firstTimer.delay, 4200);

  // 5. While ST generating, timer reschedules instead of firing evolution
  stopButtonVisible = true;
  timerHarness.flushAll();
  assert.strictEqual(apiCalls, 0);
  assert.strictEqual(timerHarness.timers.size, 1);

  // 6. When not generating & unconfigured -> skips API call
  stopButtonVisible = false;
  configured = false;
  timerHarness.flushAll();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.strictEqual(apiCalls, 0);

  // 7. Diagnostic picks up in-memory lastInjection even without state.lastInjection
  delete state.lastInjection;
  const diag = windowObj.WORLD_ENGINE_DIAG.collect();
  assert.strictEqual(diag.worldState.hasLastInjection, true);
}

async function testMemoryIsolationAndTimelineIo() {
  let saveCalls = 0;
  let timelineSaveDebouncedCalls = 0;
  let timelineSaveCalls = 0;
  let apiCalled = false;
  const eventHandlers = new Map();
  let evoRunning = false;
  let memConfigured = false;

  const memCtx = {
    chat: [
      { is_user: true, mes: 'hi' },
      { is_user: false, mes: 'reply' }
    ],
    saveChatDebounced: () => { saveCalls++; timelineSaveDebouncedCalls++; },
    saveChat: () => { saveCalls++; timelineSaveCalls++; },
    eventSource: {
      on(ev, fn) {
        if (!eventHandlers.has(ev)) eventHandlers.set(ev, []);
        eventHandlers.get(ev).push(fn);
      }
    },
    event_types: {
      CHAT_CHANGED: 'CHAT_CHANGED',
      CHAT_LOADED: 'chat_loaded',
      MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
      GENERATION_ENDED: 'GENERATION_ENDED',
      GENERATION_STARTED: 'GENERATION_STARTED',
      MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      MESSAGE_DELETED: 'MESSAGE_DELETED',
      MESSAGE_EDITED: 'MESSAGE_EDITED'
    },
    setExtensionPrompt() {}
  };

  const { sandbox, windowObj, timerHarness } = createStorageSandbox({
    globals: {
      document: { getElementById: () => null },
      SillyTavern: {
        getContext: () => memCtx
      }
    },
    window: {
      MEMORY_ENGINE_SETTINGS: {
        getSettings: () => ({
          engineEnabled: true,
          evolveMode: 'auto',
          firstLayerIsAiOpening: false,
          hideCoveredRawText: true,
          recentRawRounds: 2,
          injectIntoPrompt: false,
          apiTimeoutMs: 10000
        })
      },
      WORLD_ENGINE_API: {
        isConnectionConfigured: () => memConfigured,
        callApi: async () => { apiCalled = true; return '{}'; }
      },
      WORLD_ENGINE_EVOLUTION: {
        isRunning: () => evoRunning
      },
      WORLD_ENGINE_HISTORY: {
        isBlocked: () => false
      }
    }
  });

  loadModule(sandbox, 'memory-engine-data.js');
  loadModule(sandbox, 'memory-engine-timeline.js');
  loadModule(sandbox, 'memory-engine.js');
  windowObj.MEMORY_ENGINE.init();

  // 1. Timeline syncHidden with empty wanted set must NOT mutate extra or schedule save
  await windowObj.MEMORY_ENGINE_TIMELINE.syncHidden(new Set());
  timerHarness.flushAll();
  assert.strictEqual(timelineSaveDebouncedCalls, 0);
  assert.strictEqual(timelineSaveCalls, 0);
  assert.strictEqual(memCtx.chat[0].extra, undefined);

  // 1b. When syncHidden actually hides a message under ST slash commands, scheduleSave prefers saveChatDebounced
  memCtx.executeSlashCommandsWithOptions = async () => {};
  const msg0Id = windowObj.MEMORY_ENGINE_TIMELINE.ensureMessageId(memCtx.chat[0]);
  await windowObj.MEMORY_ENGINE_TIMELINE.syncHidden(new Set([msg0Id]));
  timerHarness.flushAll();
  assert.strictEqual(timelineSaveDebouncedCalls, 1);
  assert.strictEqual(timelineSaveCalls, 0);
  memCtx.chat[0].is_system = false;
  delete memCtx.chat[0].extra;
  delete memCtx.executeSlashCommandsWithOptions;
  timelineSaveDebouncedCalls = 0;
  saveCalls = 0;

  // 2. GENERATION_ENDED schedules 1500ms autoTimer; quiet/impersonate/dryRun GENERATION_STARTED must NOT clear it,
  //    while normal GENERATION_STARTED DOES clear it
  const genEnded = eventHandlers.get('GENERATION_ENDED') || [];
  const genStarted = eventHandlers.get('GENERATION_STARTED') || [];
  assert.ok(genEnded.length > 0);
  assert.ok(genStarted.length > 0);

  for (const fn of genEnded) fn(1);
  assert.strictEqual(timerHarness.timers.size, 1);

  for (const fn of genStarted) {
    fn('quiet', {}, false);
    fn('impersonate', {}, false);
    fn('normal', {}, true);
  }
  assert.strictEqual(timerHarness.timers.size, 1);

  for (const fn of genStarted) fn('normal', {}, false);
  assert.strictEqual(timerHarness.timers.size, 0);

  // 3. autoExtract returns early when WORLD_ENGINE_API.isConnectionConfigured() is false
  memCtx.chat.push({ is_user: true, mes: 'hi 2' }, { is_user: false, mes: 'reply 2' });
  for (const fn of genEnded) fn(3);
  assert.strictEqual(timerHarness.timers.size, 1);
  timerHarness.flushAll();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.strictEqual(apiCalled, false);
  assert.strictEqual(saveCalls, 0);

  // 4. When WORLD_ENGINE_EVOLUTION.isRunning() is true, autoExtract waits and aborts cleanly on normal GENERATION_STARTED
  memConfigured = true;
  evoRunning = true;
  memCtx.chat.push({ is_user: true, mes: 'hi 3' }, { is_user: false, mes: 'reply 3' });
  for (const fn of genEnded) fn(5);
  assert.strictEqual(timerHarness.timers.size, 1);
  timerHarness.flushAll();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  for (const fn of genStarted) fn('normal', {}, false);
  timerHarness.flushAll();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.strictEqual(apiCalled, false);
}

function testHistoryIdleNoSave() {
  let saveChatDebouncedCalls = 0;
  let saveChatCalls = 0;
  let storedState = null;
  let chat = [
    { is_user: true, mes: 'u1' },
    { is_user: false, mes: 'a1' }
  ];
  const makeDefaultState = () => ({ round: 0, events: [], factions: [], npcs: {}, locations: {} });
  const { sandbox, windowObj } = createStorageSandbox({
    globals: {
      SillyTavern: {
        getContext: () => ({
          chat,
          saveChatDebounced: () => { saveChatDebouncedCalls++; },
          saveChat: () => { saveChatCalls++; }
        })
      }
    },
    window: {
      WORLD_ENGINE_CORE: {
        getDefaultState: makeDefaultState,
        loadState: () => storedState,
        saveState: (s) => { storedState = JSON.parse(JSON.stringify(s)); },
        normalizeState: (s) => s,
        getChatId: () => 'chat-1',
        getChatLayer: () => chat.length - 1,
        restoreCheckpoint: () => null,
        clearCheckpoint: () => {},
        saveCheckpoint: () => {},
        saveFingerprint: () => {},
        hasState: () => !!storedState
      },
      WORLD_ENGINE_API: {
        getSettings: () => ({ firstLayerIsAiOpening: false, historyRetentionLayers: 0 })
      }
    }
  });

  loadModule(sandbox, 'world-engine-history.js');

  // 1. Initial init() sync creates root via saveChatDebounced (never blocking saveChat)
  windowObj.WORLD_ENGINE_HISTORY.init();
  assert.strictEqual(saveChatDebouncedCalls, 1);
  assert.strictEqual(saveChatCalls, 0);
  saveChatDebouncedCalls = 0;

  // 2. Subsequent idle sync() with no dirty changes must NOT saveChat at all
  windowObj.WORLD_ENGINE_HISTORY.sync();
  assert.strictEqual(saveChatDebouncedCalls, 0);
  assert.strictEqual(saveChatCalls, 0);

  // 3. restoreToLayer() with truncate:true when nothing was cleared must NOT saveChat
  windowObj.WORLD_ENGINE_HISTORY.restoreToLayer(1, { truncate: true });
  assert.strictEqual(saveChatDebouncedCalls, 0);
  assert.strictEqual(saveChatCalls, 0);

  // 4. commit({ skipSave: true }) saves zero times; truncating that node calls saveChatDebounced once
  chat.push({ is_user: true, mes: 'u2' }, { is_user: false, mes: 'a2' });
  windowObj.WORLD_ENGINE_HISTORY.commit({ round: 1, events: [], factions: [], npcs: {}, locations: {} }, { layer: 3, skipSave: true });
  assert.strictEqual(saveChatDebouncedCalls, 0);
  assert.strictEqual(saveChatCalls, 0);
  windowObj.WORLD_ENGINE_HISTORY.restoreToLayer(1, { truncate: true });
  assert.strictEqual(saveChatDebouncedCalls, 1);
  assert.strictEqual(saveChatCalls, 0);
}

function testUiAndCssRegressions() {
  const uiSrc = fs.readFileSync(path.join(ROOT, 'world-engine-ui.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');

  assert.strictEqual(/\bif\s*\(\s*false\s*\)/.test(uiSrc), false, 'dead if(false) block should be removed');
  assert.ok(uiSrc.includes('function renderFilterStatus(v, prefix, statusId = \'we-filter-status\')'));
  assert.ok(uiSrc.includes("renderFilterStatus(_v, '已保存：', 'we-memory-filter-status')"));
  assert.ok(uiSrc.includes('id="we-auto-delay-group"'));
  assert.ok(uiSrc.includes('id="we-auto-evolve-delay-sec"'));
  assert.ok(uiSrc.includes("evolveEveryXInput.addEventListener('input'"));
  assert.ok(uiSrc.includes('inputButtonObserver.observe(document.body, { childList: true, subtree: false })'));
  assert.ok(!uiSrc.includes('|| 65000'), '65000 fallback should be replaced with 8192 and 0 preservation');

  assert.ok(cssSrc.includes('#we-panel .act-btn-main'));
  assert.ok(cssSrc.includes('#we-panel .act-btn-sub'));
  assert.ok(cssSrc.includes('#we-panel .act-inject-switch'));
}

(async () => {
  await testApiDefaultsAndStream();
  await testWorldIsolationAndDeferral();
  await testMemoryIsolationAndTimelineIo();
  testHistoryIdleNoSave();
  testUiAndCssRegressions();
  console.log('coexistence-and-io-test.js: ALL PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
