// Vivaldi Workspace Tools - UI mod, loaded by window.html (see install.ps1 / install.sh).
// Adds a toolbar button with:
//   - "Sort tabs into workspaces": on-demand version of Workspace Rules, with a preview.
//   - "Rules": guided rule editor (add current site, suggestions for uncovered sites, live
//     match counts); rules live in chrome.storage.local and save as you type.
//   - "Close duplicate tabs": same URL in the same workspace, with a preview.
//   - Per workspace: switch, Sleep (discard all tabs) and Wake (reload sleeping tabs in batches),
//     including "No workspace" (tabs in this window that belong to none).
//   - "Edit workspaces": create, rename, change icon or emoji, reorder and delete.
//   - By default it replaces Vivaldi's workspace button and shows the current workspace.
// Relies on Vivaldi-private APIs (vivaldi.prefs, vivaldi.tabsPrivate, and Vivaldi's own
// workspace actions from its webpack registry); verified on 8.3.
(() => {
  'use strict';

  // ---- Settings ----------------------------------------------------------
  const WAKE_BATCH_SIZE = 3;      // tabs loading at the same time when waking
  const WAKE_TIMEOUT_MS = 20000;  // give up waiting on one tab after this, move on
  const RULES_STORAGE_KEY = 'workspace-tools.rules.v1';
  const BUTTON_ID = 'wst-button';
  const POPUP_ID = 'wst-popup';
  const LOG_PREFIX = '[workspace-tools]';
  // Take the place of Vivaldi's own workspace button (tab bar or wherever it sits). The
  // original stays in the page, hidden; switching falls back to it if Vivaldi's workspace
  // actions can't be found. Set to false to keep Vivaldi's button and put ours in the
  // address bar instead.
  const REPLACE_WORKSPACE_PICKER = true;
  const NATIVE_PICKER_SELECTOR = '.button-toolbar.workspace-popup:not(#wst-button)';

  const SYNTAX_HELP = [
    'Search-engine syntax, as in Google and Gmail filters. Matching ignores case.',
    '',
    'youtube           URL contains "youtube"',
    'a b   /  a AND b  both must match',
    'a OR b  /  a | b  either matches',
    '-a    /  NOT a    exclude',
    '"two words"       exact phrase',
    '( ... )           grouping',
    'site:github.com   host, including subdomains (www., gist., ...)',
    'site:github.com/Stibbz   host plus path prefix',
    'inurl:x           URL contains x (same as a bare word)',
    'intitle:x         tab title contains x',
    '',
    'As in Google, OR binds tighter than AND:',
    'site:github.com alice OR bob  =  github AND (alice OR bob).',
    'Rules are checked top to bottom; the first matching rule wins.',
  ].join('\n');

  const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

  // ---- Vivaldi data ------------------------------------------------------
  // prefs.get is callback-style in some versions and promise-style in others; 8.3 wraps the
  // result as { defaultValue, store, value }.
  async function getPrefValue(path) {
    const raw = await new Promise((resolve) => {
      const maybePromise = vivaldi.prefs.get(path, resolve);
      if (maybePromise && typeof maybePromise.then === 'function') maybePromise.then(resolve, () => resolve(undefined));
    });
    return raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw ? raw.value : raw;
  }

  // ---- Vivaldi's own workspace actions -------------------------------------
  // Vivaldi keeps workspaces in an in-memory store that writes vivaldi.workspaces.list but
  // never reads it back, so editing the pref would be overwritten on the next change. We use
  // Vivaldi's own action modules instead, from its webpack registry. That registry lives in
  // the "portal" page (main.html) that renders every window, reachable via getViews().
  // Modules are found by a marker in their source plus the shape of their export, never by
  // id, since ids change with every build. Only modules whose source matches are required.
  const WEBPACK_CHUNK_GLOBAL = 'webpackChunkgapp_browser_react';
  const INTERNAL_MODULES = {
    workspaceActions: { marker: 'addWorkspaceWithId', test: (value) => typeof value?.addWorkspace === 'function' && typeof value.setName === 'function' && typeof value.setOrder === 'function' },
    pageActions: { marker: 'closeWorkspaceTabs:', test: (value) => typeof value?.setActiveWorkspace === 'function' && typeof value.closeWorkspaceTabs === 'function' },
    dialogActions: { marker: 'showDeleteWorkspace(', test: (value) => typeof value?.showDeleteWorkspace === 'function' },
    workspaceStore: { marker: 'getRandomIcon(', test: (value) => typeof value?.getWorkspaces === 'function' && typeof value.getActiveWorkspaceId === 'function' },
  };
  let internals = null;
  let internalsFailedAt = 0;
  let internalsWarned = false;

  function findInternals() {
    const views = [window, ...(globalThis.chrome?.extension?.getViews?.() ?? [])];
    const chunks = views.map((view) => { try { return view[WEBPACK_CHUNK_GLOBAL]; } catch { return undefined; } }).find(Array.isArray);
    if (!chunks) throw new Error('webpack registry not found');
    let webpackRequire;
    chunks.push([[`wst-${Date.now()}`], {}, (runtimeRequire) => { webpackRequire = runtimeRequire; }]);
    if (!webpackRequire?.m) throw new Error('webpack require not captured');

    const found = {};
    const pending = new Map(Object.entries(INTERNAL_MODULES));
    for (const [id, factory] of Object.entries(webpackRequire.m)) {
      if (!pending.size) break;
      let source;
      try { source = Function.prototype.toString.call(factory); } catch { continue; }
      for (const [name, { marker, test }] of pending) {
        if (!source.includes(marker)) continue;
        const exports = webpackRequire(id);
        const value = test(exports) ? exports : Object.values(exports ?? {}).find(test);
        if (value) {
          found[name] = value;
          found[`${name}Exports`] = exports;
          pending.delete(name);
        }
      }
    }
    if (pending.size) throw new Error(`not found: ${[...pending.keys()].join(', ')}`);

    // The store module also exports Vivaldi's icon set; setIcon takes an index into it.
    const iconList = Object.values(found.workspaceStoreExports).find((value) => Array.isArray(value) && value.length && value.every((item) => typeof item === 'string'));
    found.icons = (iconList ?? []).map((svg, index) => ({ index, svg })).filter(({ svg }) => svg.trim().startsWith('<svg'));

    // Keep the button's name and icon current when workspaces change anywhere.
    const onStoreChange = () => refreshButton();
    found.workspaceStore.addListener?.(onStoreChange);
    window.addEventListener('pagehide', () => found.workspaceStore.removeListener?.(onStoreChange));
    return found;
  }

  // null when unavailable (Vivaldi changed its internals); retried every few seconds.
  function vivaldiInternals() {
    if (internals) return internals;
    if (Date.now() - internalsFailedAt < 5000) return null;
    try {
      internals = findInternals();
    } catch (error) {
      internalsFailedAt = Date.now();
      if (!internalsWarned) console.warn(LOG_PREFIX, 'Vivaldi workspace actions unavailable; editing is off and switching uses Vivaldi\'s button', error);
      internalsWarned = true;
    }
    return internals;
  }

  async function getWorkspaces() {
    const store = vivaldiInternals()?.workspaceStore;
    if (store) {
      try { return [...store.getWorkspaces()]; } catch (error) { console.warn(LOG_PREFIX, 'workspace store read failed', error); }
    }
    const list = await getPrefValue('vivaldi.workspaces.list');
    return Array.isArray(list) ? list : [];
  }

  async function currentWindowId() {
    try {
      if (globalThis.chrome?.windows?.getCurrent) return (await chrome.windows.getCurrent()).id;
    } catch { /* fall through */ }
    return (await getCurrentTab())?.tab.windowId;
  }

  function extDataOf(tab) {
    try { return tab.vivExtData ? JSON.parse(tab.vivExtData) : {}; } catch { return {}; }
  }

  // Real page tabs only: DevTools windows have id -1, web panels carry a panelId.
  async function getPageTabs() {
    const tabs = await chrome.tabs.query({});
    return tabs
      .filter((tab) => tab.id >= 0 && extDataOf(tab).panelId === undefined)
      .map((tab) => ({ tab, workspaceId: extDataOf(tab).workspaceId }));
  }

  // workspaceId undefined means "No workspace"; like Vivaldi, those count per window.
  const inWorkspace = (entry, workspaceId, windowId) => entry.workspaceId === workspaceId
    && (workspaceId !== undefined || windowId === undefined || entry.tab.windowId === windowId);

  async function tabsInWorkspace(workspaceId, windowId) {
    return (await getPageTabs()).filter((entry) => inWorkspace(entry, workspaceId, windowId)).map((entry) => entry.tab);
  }

  async function workspaceIdOfTab(tabId) {
    try { return extDataOf(await chrome.tabs.get(tabId)).workspaceId; } catch { return undefined; }
  }

  const isWebTab = (tab) => /^https?:/i.test(tab.url || '');

  // ---- Rule expressions --------------------------------------------------
  class RuleSyntaxError extends Error {
    constructor(message, position) {
      super(message);
      this.position = position;
    }
  }

  function tokenize(expression) {
    const tokens = [];
    let position = 0;
    while (position < expression.length) {
      const character = expression[position];
      if (/\s/.test(character)) { position++; continue; }
      if (character === '(' || character === ')') { tokens.push({ type: character, position }); position++; continue; }
      if (character === '|') { tokens.push({ type: 'OR', position }); position++; continue; }
      // A leading "-" excludes; inside a word (my-site.com) it is just a character.
      if (character === '-' && position + 1 < expression.length && !/\s/.test(expression[position + 1])) {
        tokens.push({ type: 'NOT', position });
        position++;
        continue;
      }

      const start = position;
      let operator = null;
      const operatorMatch = /^(site|inurl|intitle):/i.exec(expression.slice(position));
      if (operatorMatch) {
        operator = operatorMatch[1].toLowerCase();
        position += operatorMatch[0].length;
      }

      let value;
      let isQuoted = false;
      if (expression[position] === '"') {
        const closingIndex = expression.indexOf('"', position + 1);
        if (closingIndex < 0) throw new RuleSyntaxError('Missing closing quote', position);
        value = expression.slice(position + 1, closingIndex);
        position = closingIndex + 1;
        isQuoted = true;
      } else {
        const wordMatch = /^[^\s()|"]+/.exec(expression.slice(position));
        if (!wordMatch) throw new RuleSyntaxError(`${operator ? operator + ':' : 'Term'} needs a value`, start);
        value = wordMatch[0];
        position += value.length;
      }

      // Like Google, only uppercase OR/AND/NOT are operators; "or" is an ordinary word.
      if (!operator && !isQuoted && (value === 'OR' || value === 'AND' || value === 'NOT')) {
        tokens.push({ type: value, position: start });
      } else {
        tokens.push({ type: 'TERM', operator: operator ?? 'inurl', value: value.toLowerCase(), position: start });
      }
    }
    return tokens;
  }

  // Grammar (Google/Gmail precedence, OR tighter than AND):
  //   and   := or ( [AND] or )*
  //   or    := unary ( OR unary )*
  //   unary := ( NOT | - ) unary | '(' and ')' | term
  // Returns null for an empty expression.
  function parseRuleExpression(expression) {
    const tokens = tokenize(expression);
    if (!tokens.length) return null;
    let index = 0;
    const peek = () => tokens[index];
    const fail = (message, token) => { throw new RuleSyntaxError(message, token ? token.position : expression.length); };

    function parseAnd() {
      const parts = [parseOr()];
      while (index < tokens.length && peek().type !== ')') {
        if (peek().type === 'AND') index++;
        parts.push(parseOr());
      }
      return parts.length === 1 ? parts[0] : { type: 'AND', parts };
    }

    function parseOr() {
      const parts = [parseUnary()];
      while (peek()?.type === 'OR') {
        index++;
        parts.push(parseUnary());
      }
      return parts.length === 1 ? parts[0] : { type: 'OR', parts };
    }

    function parseUnary() {
      const token = peek();
      if (!token) fail('Expression ends after an operator');
      if (token.type === 'NOT') {
        index++;
        return { type: 'NOT', part: parseUnary() };
      }
      if (token.type === '(') {
        index++;
        const inner = parseAnd();
        if (peek()?.type !== ')') fail('Missing )', token);
        index++;
        return inner;
      }
      if (token.type === 'TERM') {
        index++;
        return token;
      }
      return fail(`Unexpected ${token.type}`, token);
    }

    const tree = parseAnd();
    if (index < tokens.length) fail('Unexpected )', peek());
    return tree;
  }

  function pageOf(tab) {
    const url = tab.url || '';
    let host = '';
    let path = '';
    try {
      const parsed = new URL(url);
      host = parsed.hostname.toLowerCase();
      path = (parsed.pathname + parsed.search).toLowerCase();
    } catch { /* non-URL: only bare words can match */ }
    return { url: url.toLowerCase(), host, path, title: (tab.title || '').toLowerCase() };
  }

  function matchesTerm(term, page) {
    switch (term.operator) {
      case 'site': {
        // "site:a.com,b.com" means any of them. The Exclude field used to save lists this way.
        if (/^[^/]*,/.test(term.value)) {
          return term.value.split(',').filter(Boolean).some((value) => matchesTerm({ ...term, value }, page));
        }
        const slashIndex = term.value.indexOf('/');
        const host = slashIndex < 0 ? term.value : term.value.slice(0, slashIndex);
        const pathPrefix = slashIndex < 0 ? '' : term.value.slice(slashIndex);
        const hostMatches = page.host === host || page.host.endsWith('.' + host);
        return hostMatches && page.path.startsWith(pathPrefix);
      }
      case 'intitle':
        return page.title.includes(term.value);
      default:
        return page.url.includes(term.value);
    }
  }

  function evaluate(node, page) {
    switch (node.type) {
      case 'AND': return node.parts.every((part) => evaluate(part, page));
      case 'OR': return node.parts.some((part) => evaluate(part, page));
      case 'NOT': return !evaluate(node.part, page);
      default: return matchesTerm(node, page);
    }
  }

  // ---- Rule storage ------------------------------------------------------
  // Vivaldi's UI page has localStorage set to null, so rules live in chrome.storage.local
  // (survives restarts). That API is async while the UI reads rules synchronously, so we keep
  // an in-memory copy: loaded once at startup, written through on every save, and refreshed
  // from onChanged so several Vivaldi windows (each its own window.html) stay in step.
  // Outside Vivaldi (preview/preview.html) there is no chrome.storage; use localStorage there.
  // Shape: [{ workspaceId, expression }], ordered; first match wins.
  const extensionStorage = globalThis.chrome?.storage?.local ?? null;
  let cachedRules = [];

  const toStoredRules = (rules) => rules.map(({ workspaceId, expression }) => ({ workspaceId, expression }));

  const rulesReady = (async () => {
    try {
      const stored = extensionStorage
        ? (await extensionStorage.get(RULES_STORAGE_KEY))[RULES_STORAGE_KEY]
        : JSON.parse(globalThis.localStorage?.getItem(RULES_STORAGE_KEY) ?? 'null');
      if (Array.isArray(stored)) cachedRules = toStoredRules(stored);
    } catch (error) {
      console.error(LOG_PREFIX, 'could not load rules', error);
    }
  })();

  globalThis.chrome?.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName === 'local' && RULES_STORAGE_KEY in changes) {
      const updated = changes[RULES_STORAGE_KEY].newValue;
      cachedRules = Array.isArray(updated) ? toStoredRules(updated) : [];
    }
  });

  // Returns a copy: callers edit it freely and hand it back to saveRules.
  function loadRules() {
    return cachedRules.map((rule) => ({ ...rule }));
  }

  function saveRules(rules) {
    cachedRules = toStoredRules(rules);
    const snapshot = loadRules();
    if (extensionStorage) {
      extensionStorage.set({ [RULES_STORAGE_KEY]: snapshot }).catch((error) => console.error(LOG_PREFIX, 'could not save rules', error));
    } else {
      globalThis.localStorage?.setItem(RULES_STORAGE_KEY, JSON.stringify(snapshot));
    }
  }

  function compileRules(rules) {
    const compiled = [];
    for (const [index, rule] of rules.entries()) {
      if (rule.workspaceId === undefined || rule.workspaceId === null) continue; // unfinished rule in the editor
      try {
        const tree = parseRuleExpression(rule.expression);
        if (tree) compiled.push({ index, workspaceId: rule.workspaceId, tree });
      } catch (error) {
        console.warn(LOG_PREFIX, `skipping invalid rule "${rule.expression}": ${error.message}`);
      }
    }
    return compiled;
  }

  // ---- Sort --------------------------------------------------------------
  async function planSort() {
    const workspaces = await getWorkspaces();
    const nameById = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
    const rules = compileRules(loadRules());
    const moves = [];
    for (const { tab, workspaceId } of await getPageTabs()) {
      if (!isWebTab(tab)) continue;
      const page = pageOf(tab);
      const rule = rules.find((candidate) => evaluate(candidate.tree, page));
      if (!rule || rule.workspaceId === workspaceId) continue;
      if (!nameById.has(rule.workspaceId)) {
        console.warn(LOG_PREFIX, 'rule points at a deleted workspace', rule.workspaceId);
        continue;
      }
      moves.push({ tab, fromName: nameById.get(workspaceId) ?? '(none)', toName: nameById.get(rule.workspaceId), toId: rule.workspaceId });
    }
    return moves;
  }

  async function applySort(moves) {
    const groups = new Map();
    for (const move of moves) {
      const key = `${move.tab.windowId}|${move.toId}`;
      if (!groups.has(key)) groups.set(key, { windowId: move.tab.windowId, workspaceId: move.toId, tabIds: [] });
      groups.get(key).tabIds.push(move.tab.id);
    }

    let failedCount = 0;
    for (const { windowId, workspaceId, tabIds } of groups.values()) {
      // Since 8.3 writing vivExtData.workspaceId is ignored; this is the call Vivaldi's own UI uses.
      try {
        await vivaldi.tabsPrivate.move({ tabIds, target: 'last', windowId, tweaks: ['do-not-reparent'], workspaceId });
      } catch (error) {
        console.error(LOG_PREFIX, 'tabsPrivate.move failed', error);
      }
      // The workspace change lands asynchronously; poll up to ~2s before counting failures.
      let pendingIds = tabIds;
      for (let attempt = 0; attempt < 20 && pendingIds.length; attempt++) {
        await delay(100);
        const results = await Promise.all(pendingIds.map(async (id) => ((await workspaceIdOfTab(id)) === workspaceId ? null : id)));
        pendingIds = results.filter((id) => id !== null);
      }
      if (pendingIds.length) console.warn(LOG_PREFIX, 'tabs did not move', pendingIds);
      failedCount += pendingIds.length;
    }
    return { movedCount: moves.length - failedCount, failedCount };
  }

  // ---- Close duplicates --------------------------------------------------
  // Duplicates are exact URL matches within the same workspace; the same page in two
  // workspaces is treated as intentional.
  async function planDuplicateClose() {
    const workspaces = await getWorkspaces();
    const nameById = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
    const groups = new Map();
    for (const { tab, workspaceId } of await getPageTabs()) {
      if (!tab.url) continue;
      const key = `${workspaceId}|${tab.url}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(tab);
    }

    // Keep the copy you'd least want to lose: active, then pinned, then awake, then oldest.
    const keepScore = (tab) => (tab.active ? 8 : 0) + (tab.pinned ? 4 : 0) + (tab.discarded ? 0 : 2);
    const closures = [];
    for (const tabs of groups.values()) {
      if (tabs.length < 2) continue;
      const [, ...extras] = [...tabs].sort((a, b) => keepScore(b) - keepScore(a) || a.index - b.index);
      for (const tab of extras) {
        if (tab.active || tab.pinned) continue;
        closures.push({ tab, workspaceName: nameById.get(extDataOf(tab).workspaceId) ?? '(none)' });
      }
    }
    return closures;
  }

  async function applyDuplicateClose(closures) {
    try {
      await chrome.tabs.remove(closures.map((closure) => closure.tab.id));
      return closures.length;
    } catch (error) {
      // One stale id fails the whole batch; fall back to closing one by one.
      console.warn(LOG_PREFIX, 'batch close failed, retrying per tab', error);
      let closedCount = 0;
      for (const { tab } of closures) {
        try { await chrome.tabs.remove(tab.id); closedCount++; } catch { /* already gone */ }
      }
      return closedCount;
    }
  }

  // ---- Sleep / Wake ------------------------------------------------------
  async function sleepWorkspace(workspaceId, windowId) {
    let sleptCount = 0;
    for (const tab of await tabsInWorkspace(workspaceId, windowId)) {
      // Chromium refuses to discard the active tab; audible tabs would cut off playback.
      if (tab.discarded || tab.active || tab.audible) continue;
      try {
        await chrome.tabs.discard(tab.id);
        sleptCount++;
      } catch (error) {
        console.warn(LOG_PREFIX, 'discard failed', tab.id, error);
      }
    }
    return sleptCount;
  }

  async function waitUntilLoaded(tabId) {
    const deadline = Date.now() + WAKE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        if ((await chrome.tabs.get(tabId)).status === 'complete') return;
      } catch {
        return; // tab was closed meanwhile
      }
      await delay(500);
    }
  }

  // Batched so a workspace full of Forma/ACC tabs doesn't start every 3D app at once.
  async function wakeWorkspace(workspaceId, windowId, onProgress) {
    const sleepingTabs = (await tabsInWorkspace(workspaceId, windowId)).filter((tab) => tab.discarded);
    for (let start = 0; start < sleepingTabs.length; start += WAKE_BATCH_SIZE) {
      const batch = sleepingTabs.slice(start, start + WAKE_BATCH_SIZE);
      await Promise.all(batch.map(async (tab) => {
        try {
          await chrome.tabs.reload(tab.id);
          await delay(300); // let status leave its pre-reload value before polling
          await waitUntilLoaded(tab.id);
        } catch (error) {
          console.warn(LOG_PREFIX, 'reload failed', tab.id, error);
        }
      }));
      onProgress?.(Math.min(start + WAKE_BATCH_SIZE, sleepingTabs.length), sleepingTabs.length);
    }
    return sleepingTabs.length;
  }


  // ---- Rule builder ------------------------------------------------------
  // The editor shows a rule as "Site is / URL contains / Title contains" plus a list of
  // values and saves it as an ordinary expression, so the stored format is unchanged.
  // Anything the simple form can't express stays editable as an advanced query.
  const RULE_KINDS = {
    site: { label: 'Site is', operator: 'site', placeholder: 'youtube.com' },
    url: { label: 'URL contains', operator: 'inurl', placeholder: '/wiki/' },
    title: { label: 'Title contains', operator: 'intitle', placeholder: 'invoice' },
    query: { label: 'Advanced query', placeholder: 'site:github.com -inurl:issues' },
  };

  // A rule is "<base> -x -y": trailing exclusions are split off and edited as their own
  // fields, so "inurl:draak.org -site:glance.draak.org" shows as URL contains draak.org,
  // except glance.draak.org. The editor state is { kind, values, query, excludes }.
  function describeExpression(expression) {
    const { base, excludes } = splitExclusions(expression || '');
    return { ...describeBase(base), query: base, excludes };
  }

  // Peels "-term" parts off the end, but only where they are top-level ANDs:
  // "a OR -b" and "a AND -b" stay whole, and a rule is never reduced to nothing.
  function splitExclusions(expression) {
    let tokens;
    try { tokens = tokenize(expression); } catch { return { base: expression, excludes: [] }; }
    const excludes = [];
    let end = tokens.length;
    while (end >= 3 && tokens[end - 2].type === 'NOT' && tokens[end - 1].type === 'TERM'
      && !['OR', 'AND', 'NOT', '('].includes(tokens[end - 3].type)) {
      excludes.unshift(formatExclusion(tokens[end - 1]));
      end -= 2;
    }
    const base = end === tokens.length ? expression : expression.slice(0, tokens[end].position).trimEnd();
    return { base, excludes };
  }

  // Shown without "site:" since sites are the common case; other operators stay visible.
  function formatExclusion(term) {
    return (term.operator === 'site' ? '' : `${term.operator}:`) + quoteIfNeeded(term.value);
  }

  // What the user typed in an exclusion field, as a term: "glance.draak.org" -> site:glance.draak.org,
  // "intitle:draft" stays as written. Empty input gives ''.
  function exclusionTerm(text) {
    const operatorMatch = /^(site|inurl|intitle):(.*)$/i.exec(text.trim());
    if (!operatorMatch) {
      const site = normalizeSite(text);
      return site ? `site:${site}` : '';
    }
    const operator = operatorMatch[1].toLowerCase();
    const value = operator === 'site' ? normalizeSite(operatorMatch[2]) : quoteIfNeeded(operatorMatch[2]);
    return value && value !== '""' ? `${operator}:${value}` : '';
  }

  // An exclusion field takes a comma-separated list of sites, like the main field. Text that
  // starts with inurl: or intitle: is one phrase, commas included.
  const exclusionTerms = (text) => (/^\s*(inurl|intitle):/i.test(text) ? [text] : splitValues(text)).map(exclusionTerm).filter(Boolean);

  // AND is the loosest operator, so appending "-x" always means "<base> and not x", even when
  // the base contains OR. Exclusions without a base would match everything else, so drop them.
  function composeExpression(base, excludes) {
    if (!base.trim()) return '';
    return [base.trim(), ...excludes.flatMap(exclusionTerms).map((term) => `-${term}`)].join(' ');
  }

  // "a OR b OR c" where every term uses the same operator maps onto the simple form.
  function describeBase(expression) {
    const advanced = { kind: 'query', values: [] };
    let tokens;
    try { tokens = tokenize(expression || ''); } catch { return advanced; }
    if (!tokens.length) return { kind: 'site', values: [] };
    if (tokens.length % 2 === 0) return advanced;
    let operator = null;
    const values = [];
    for (const [index, token] of tokens.entries()) {
      if (index % 2 === 1) {
        if (token.type !== 'OR') return advanced;
        continue;
      }
      if (token.type !== 'TERM' || (operator && token.operator !== operator)) return advanced;
      operator = token.operator;
      values.push(token.value);
    }
    return { kind: Object.keys(RULE_KINDS).find((kind) => RULE_KINDS[kind].operator === operator), values };
  }

  const splitValues = (text) => text.split(',').map((value) => value.trim()).filter(Boolean);

  // Accepts what people paste: "https://www.youtube.com/" becomes "youtube.com".
  function normalizeSite(value) {
    return value.trim().toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
      .replace(/^www\./, '')
      .replace(/[\s"()|]/g, '')
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '');
  }

  function quoteIfNeeded(value) {
    const clean = value.replace(/"/g, '').trim();
    return /[\s()|]/.test(clean) ? `"${clean}"` : clean;
  }

  function buildExpression(kind, values) {
    const { operator } = RULE_KINDS[kind];
    return values
      .map((value) => (kind === 'site' ? normalizeSite(value) : quoteIfNeeded(value)))
      .filter((value) => value && value !== '""')
      .map((value) => `${operator}:${value}`)
      .join(' OR ');
  }

  function siteOf(url) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      const firstSegment = parsed.pathname.split('/').filter(Boolean)[0]?.toLowerCase();
      return { host, section: firstSegment ? `${host}/${firstSegment}` : null };
    } catch {
      return null;
    }
  }

  function firstMatchingRule(rules, page) {
    return compileRules(rules).find((rule) => evaluate(rule.tree, page)) ?? null;
  }

  async function getCurrentTab() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs.find((candidate) => candidate.id >= 0 && extDataOf(candidate).panelId === undefined);
      return tab ? { tab, workspaceId: extDataOf(tab).workspaceId } : null;
    } catch {
      return null;
    }
  }

  // Sites with open tabs that no rule covers yet, busiest first, each with the workspace
  // most of its tabs are already in.
  function uncoveredSites(entries, rules) {
    const compiled = compileRules(rules);
    const bySite = new Map();
    for (const { tab, workspaceId } of entries) {
      if (!isWebTab(tab)) continue;
      const page = pageOf(tab);
      if (compiled.some((rule) => evaluate(rule.tree, page))) continue;
      const site = siteOf(tab.url);
      if (!site?.host) continue;
      if (!bySite.has(site.host)) bySite.set(site.host, { host: site.host, tabs: [], workspaceCounts: new Map() });
      const entry = bySite.get(site.host);
      entry.tabs.push(tab);
      if (workspaceId !== undefined) entry.workspaceCounts.set(workspaceId, (entry.workspaceCounts.get(workspaceId) ?? 0) + 1);
    }
    return [...bySite.values()]
      .map((entry) => ({ ...entry, workspaceId: [...entry.workspaceCounts].sort((a, b) => b[1] - a[1])[0]?.[0] }))
      .sort((a, b) => b.tabs.length - a.tabs.length || a.host.localeCompare(b.host));
  }

  // ---- UI helpers --------------------------------------------------------
  // Static SVG markup only; nothing user- or page-supplied goes through innerHTML.
  const ICONS = {
    app: '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1.2"/><rect x="9" y="1.5" width="5.5" height="5.5" rx="1.2"/><rect x="1.5" y="9" width="5.5" height="5.5" rx="1.2"/><rect x="9" y="9" width="5.5" height="5.5" rx="1.2" opacity=".45"/></svg>',
    back: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3 5 8l5 5"/></svg>',
    chevron: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 3 5 5-5 5"/></svg>',
    sort: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="1.5" y="2" width="5" height="12" rx="1"/><rect x="9.5" y="2" width="5" height="12" rx="1"/><path d="M4 6h8m-2-2 2 2-2 2"/></svg>',
    rules: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M2 4h3m3 0h6M2 8h7m3 0h2M2 12h2m3 0h7"/><circle cx="6.5" cy="4" r="1.5"/><circle cx="10.5" cy="8" r="1.5"/><circle cx="5.5" cy="12" r="1.5"/></svg>',
    duplicate: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 2.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 2.5 11"/></svg>',
    sleep: '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M13.5 10.2A6 6 0 0 1 5.8 2.5a6 6 0 1 0 7.7 7.7Z"/></svg>',
    wake: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="3"/><path d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3 3l1 1M12 12l1 1M3 13l1-1M12 4l1-1"/></svg>',
    up: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m4 10 4-4 4 4"/></svg>',
    down: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg>',
    trash: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h11M6 4V2.5h4V4m-6 0 .6 9.1a1 1 0 0 0 1 .9h4.8a1 1 0 0 0 1-.9L12 4"/></svg>',
    plus: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>',
    check: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8.5 3 3 7-7"/></svg>',
    globe: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="8" r="6.3"/><path d="M1.7 8h12.6M8 1.7c-3.2 3.4-3.2 9.2 0 12.6m0-12.6c3.2 3.4 3.2 9.2 0 12.6"/></svg>',
    workspace: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="1.5" y="3" width="13" height="10" rx="1.5"/><path d="M1.5 6h13"/></svg>',
    arrow: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h10m-3.5-3.5L13 8l-3.5 3.5"/></svg>',
  };

  const plural = (count, word, pluralWord = `${word}s`) => `${count} ${count === 1 ? word : pluralWord}`;

  function element(tag, properties = {}, children = []) {
    const node = document.createElement(tag);
    Object.assign(node, properties);
    node.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
    return node;
  }

  function icon(name, className = '') {
    const node = element('span', { className: `wst-glyph ${className}`.trim() });
    node.innerHTML = ICONS[name];
    return node;
  }

  function button(label, onClick, { variant = '', iconName, title } = {}) {
    const node = element('button', { type: 'button', className: `wst-button ${variant}`.trim(), onclick: onClick });
    if (iconName) node.append(icon(iconName));
    if (label) node.append(element('span', { textContent: label }));
    if (title) node.title = title;
    return node;
  }

  function iconButton(name, title, onClick) {
    const node = button('', onClick, { variant: 'wst-icon-button', iconName: name, title });
    node.setAttribute('aria-label', title);
    return node;
  }

  // Vivaldi draws the select arrow with a pseudo-element on a wrapper; same here.
  function selectBox(options, value, onChange, { placeholder, className = '' } = {}) {
    const select = element('select');
    const hasValue = options.some((option) => option.value === value);
    if (placeholder && !hasValue) select.append(element('option', { value: '', textContent: placeholder, disabled: true, selected: true }));
    for (const option of options) select.append(element('option', { value: option.value, textContent: option.label, selected: option.value === value }));
    select.onchange = () => onChange(select.value);
    return element('span', { className: `wst-select ${className}`.trim() }, [select]);
  }

  function workspaceOptions(workspaces) {
    return workspaces.map((workspace) => ({ value: String(workspace.id), label: workspace.name }));
  }

  const workspaceById = (workspaces, id) => workspaces.find((workspace) => String(workspace.id) === String(id));

  function favicon(tab) {
    if (!tab?.favIconUrl) return icon('globe', 'wst-favicon');
    const image = element('img', { className: 'wst-favicon', src: tab.favIconUrl, width: 16, height: 16, alt: '' });
    image.onerror = () => image.replaceWith(icon('globe', 'wst-favicon'));
    return image;
  }

  // Same precedence as Vivaldi's picker: emoji, then the chosen icon, then a default.
  // Vivaldi stores the icon as SVG markup; it is drawn as a CSS mask (never inserted as
  // markup), so it takes the theme's text colour and can't run anything.
  function workspaceAvatar(workspace, className = 'wst-avatar') {
    const emoji = typeof workspace?.emoji === 'string' ? workspace.emoji.trim() : '';
    if (emoji) return element('span', { className: `${className} wst-emoji`, textContent: emoji });
    const svg = typeof workspace?.icon === 'string' ? workspace.icon.trim() : '';
    if (svg.startsWith('<svg')) {
      const markup = svg.includes('xmlns=') ? svg : svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
      const node = element('span', { className: `${className} wst-masked` });
      const mask = `url("data:image/svg+xml,${encodeURIComponent(markup)}") center / contain no-repeat`;
      node.append(element('span', { className: 'wst-mask' }));
      node.firstChild.style.setProperty('-webkit-mask', mask);
      return node;
    }
    return icon('workspace', className);
  }

  function setBusy(popup, isBusy) {
    for (const node of popup.querySelectorAll('button, input, select')) node.disabled = isBusy;
  }

  function section(title, children, { hint, action } = {}) {
    return element('section', { className: 'wst-section' }, [
      element('h3', { className: 'wst-section-title' }, [element('span', { textContent: title }), action ?? null]),
      hint ? element('p', { className: 'wst-hint', textContent: hint }) : null,
      ...children,
    ]);
  }

  function notice(text, actions = [], tone = '') {
    return element('div', { className: `wst-notice ${tone}`.trim(), role: 'status' }, [
      element('span', { className: 'wst-notice-text', textContent: text }),
      ...actions,
    ]);
  }

  // Every view is header + scrolling body + optional footer, like Vivaldi's dialogs.
  function showView(popup, { title, onBack, body, footer, wide = false }) {
    popup.classList.toggle('wst-wide', wide);
    popup.replaceChildren(...[
      element('header', { className: 'wst-header' }, [
        onBack ? iconButton('back', 'Back', onBack) : icon('app', 'wst-header-icon'),
        element('h2', { textContent: title }),
      ]),
      element('div', { className: 'wst-body' }, body),
      footer?.length ? element('footer', { className: 'wst-footer' }, footer) : null,
    ].filter(Boolean));
  }

  // ---- Quick add ---------------------------------------------------------
  // "Always put <site> in <workspace> [Add rule]": the shortest path to a working rule.
  function quickAddControls({ site, workspaces, workspaceId, onAdd, compact = false }) {
    let scope = site.host;
    let chosenId = workspaceById(workspaces, workspaceId) ? String(workspaceId) : '';
    const addButton = button(compact ? 'Add' : 'Add rule', () => {
      const workspace = workspaceById(workspaces, chosenId);
      if (workspace) onAdd({ workspaceId: workspace.id, expression: `site:${scope}` }, workspace);
    }, { variant: 'wst-primary', iconName: compact ? 'plus' : undefined });
    addButton.disabled = !chosenId;

    const workspaceSelect = selectBox(workspaceOptions(workspaces), chosenId, (value) => {
      chosenId = value;
      addButton.disabled = !chosenId;
    }, { placeholder: 'Choose workspace…' });

    if (compact) return element('div', { className: 'wst-quick-row' }, [workspaceSelect, addButton]);

    const scopeControl = site.section
      ? selectBox([
        { value: site.host, label: `All of ${site.host}` },
        { value: site.section, label: `Only ${site.section}` },
      ], scope, (value) => { scope = value; })
      : null;
    return element('div', { className: 'wst-quick' }, [
      scopeControl,
      element('div', { className: 'wst-quick-row' }, [
        element('span', { className: 'wst-label', textContent: 'goes to' }),
        workspaceSelect,
        addButton,
      ]),
    ]);
  }

  function addRule(rule) {
    const rules = loadRules();
    rules.push(rule);
    saveRules(rules);
    return rules.length - 1;
  }

  async function countMatchingTabs(expression) {
    const tree = parseRuleExpression(expression);
    return (await getPageTabs()).filter((entry) => isWebTab(entry.tab) && evaluate(tree, pageOf(entry.tab))).length;
  }

  // ---- Main view ---------------------------------------------------------
  async function renderMain(popup, { flash } = {}) {
    const [workspaces, entries, current, moves, duplicates] = await Promise.all([
      getWorkspaces(), getPageTabs(), getCurrentTab(), planSort(), planDuplicateClose(),
    ]);
    const rules = loadRules();
    const canEdit = Boolean(vivaldiInternals());
    const newWorkspaceRow = canEdit
      ? element('div', { className: 'wst-item wst-workspace' }, [
        element('button', { type: 'button', className: 'wst-switch wst-new', onclick: () => renderManage(popup, { create: true }) }, [
          icon('plus', 'wst-avatar'),
          element('span', { className: 'wst-item-text' }, [element('span', { className: 'wst-item-title', textContent: 'New workspace' })]),
        ]),
      ])
      : null;

    showView(popup, {
      title: 'Workspace Tools',
      body: [
        flash ?? null,
        currentSiteCard(popup, { current, workspaces, rules }),
        section('Workspaces', [
          // The switchable workspaces sit in their own island, apart from the actions below.
          element('div', { className: 'wst-island' }, [
            ...(workspaces.length
              ? [NO_WORKSPACE, ...workspaces].map((workspace) => workspaceRow(popup, workspace, entries, current))
              : [element('p', { className: 'wst-hint', textContent: 'No workspaces yet.' })]),
            newWorkspaceRow,
          ]),
        ], {
          action: canEdit && workspaces.length
            ? button('Edit', () => renderManage(popup), { variant: 'wst-link wst-section-action', title: 'Rename, change icon, reorder or delete workspaces' })
            : null,
        }),
        section('Tidy up', [
          menuRow({
            iconName: 'sort',
            label: 'Sort tabs into workspaces',
            detail: !rules.length ? 'Add a rule first' : moves.length ? `${plural(moves.length, 'tab')} to move` : 'Everything is in place',
            onClick: () => (rules.length ? renderSortPreview(popup) : renderRules(popup)),
            badge: moves.length || null,
            // Nothing to do when every tab already matches its rule; without rules it opens the editor.
            disabled: rules.length > 0 && !moves.length,
          }),
          menuRow({
            iconName: 'rules',
            label: 'Rules',
            detail: rules.length ? plural(rules.length, 'rule') : 'Decide which sites go where',
            onClick: () => renderRules(popup),
          }),
          menuRow({
            iconName: 'duplicate',
            label: 'Close duplicate tabs',
            detail: duplicates.length ? `${plural(duplicates.length, 'duplicate')} found` : 'No duplicates',
            onClick: () => renderDuplicatePreview(popup),
            disabled: !duplicates.length,
          }),
        ]),
      ],
    });
  }

  // Vivaldi's entry for tabs that belong to no workspace (switching to it sets none).
  const NO_WORKSPACE = Object.freeze({ id: undefined, name: 'No workspace' });

  function menuRow({ iconName, label, detail, onClick, disabled = false, badge = null }) {
    const row = element('button', { type: 'button', className: 'wst-item wst-menu-row', onclick: onClick, disabled }, [
      icon(iconName, 'wst-item-icon'),
      element('span', { className: 'wst-item-text' }, [
        element('span', { className: 'wst-item-title', textContent: label }),
        element('span', { className: 'wst-item-detail', textContent: detail }),
      ]),
      badge ? element('span', { className: 'wst-badge', textContent: String(badge) }) : null,
      icon('chevron', 'wst-item-chevron'),
    ]);
    return row;
  }

  function currentSiteCard(popup, { current, workspaces, rules }) {
    const site = current && isWebTab(current.tab) ? siteOf(current.tab.url) : null;
    if (!site?.host) {
      return element('div', { className: 'wst-card wst-card-muted' }, [
        icon('globe', 'wst-favicon'),
        element('span', { textContent: 'Open a web page to make a rule for its site in one click.' }),
      ]);
    }

    const head = element('div', { className: 'wst-card-head' }, [
      favicon(current.tab),
      element('div', { className: 'wst-card-title' }, [
        element('strong', { textContent: site.host }),
        element('span', { className: 'wst-item-detail', textContent: 'Current tab' }),
      ]),
    ]);

    const match = firstMatchingRule(rules, pageOf(current.tab));
    if (match) {
      const target = workspaceById(workspaces, match.workspaceId);
      const misplaced = target && String(current.workspaceId) !== String(target.id);
      return element('div', { className: 'wst-card' }, [
        head,
        element('div', { className: 'wst-covered' }, [
          icon('check', 'wst-ok'),
          element('span', { textContent: target ? `Goes to ${target.name}` : 'Rule points at a deleted workspace' }),
          element('span', { className: 'wst-item-detail', textContent: `· rule ${match.index + 1}` }),
          button('Edit', () => renderRules(popup, { focusIndex: match.index }), { variant: 'wst-link' }),
        ]),
        misplaced ? element('p', { className: 'wst-hint', textContent: 'This tab is in another workspace right now. Sort tabs to move it.' }) : null,
      ]);
    }

    return element('div', { className: 'wst-card' }, [
      head,
      element('p', { className: 'wst-card-lead', textContent: 'No rule for this site yet. Where should it go?' }),
      quickAddControls({
        site,
        workspaces,
        workspaceId: current.workspaceId,
        onAdd: async (rule, workspace) => {
          addRule(rule);
          await renderMain(popup, { flash: await addedNotice(popup, rule, workspace) });
        },
      }),
    ]);
  }

  // After adding a rule, say what it does and offer to apply it right away.
  async function addedNotice(popup, rule, workspace) {
    const moves = (await planSort()).filter((move) => String(move.toId) === String(workspace.id));
    const matching = await countMatchingTabs(rule.expression);
    const text = `Added: ${rule.expression.replace(/^site:/, '')} → ${workspace.name}. `
      + (moves.length ? `${plural(moves.length, 'open tab')} can move there now.` : `${plural(matching, 'open tab')} already there.`);
    return notice(text, moves.length ? [button('Sort now', () => renderSortPreview(popup), { variant: 'wst-primary' })] : [], 'wst-success');
  }

  function workspaceRow(popup, workspace, entries, current) {
    const isNone = workspace.id === undefined;
    const windowId = isNone ? current?.tab.windowId : undefined;
    const tabs = entries.filter((entry) => inWorkspace(entry, workspace.id, windowId)).map((entry) => entry.tab);
    const sleepingCount = tabs.filter((tab) => tab.discarded).length;
    const awakeCount = tabs.length - sleepingCount;
    const detail = element('span', {
      className: 'wst-item-detail',
      textContent: plural(tabs.length, 'tab') + (sleepingCount ? ` · ${sleepingCount} asleep` : '') + (isNone ? ' in this window' : ''),
    });
    const scope = isNone ? 'tabs without a workspace in this window' : 'tabs in this workspace';

    const sleepButton = iconButton('sleep', `Sleep: unload all ${scope}`, async () => {
      setBusy(popup, true);
      detail.textContent = 'Putting tabs to sleep…';
      await sleepWorkspace(workspace.id, windowId);
      renderMain(popup);
    });
    const wakeButton = iconButton('wake', `Wake: reload sleeping ${scope}, a few at a time`, async () => {
      setBusy(popup, true);
      await wakeWorkspace(workspace.id, windowId, (doneCount, totalCount) => { detail.textContent = `Waking ${doneCount} of ${totalCount}…`; });
      renderMain(popup);
    });
    sleepButton.disabled = awakeCount === 0;
    wakeButton.disabled = sleepingCount === 0;

    const isCurrent = current && current.workspaceId === workspace.id;
    const switchButton = element('button', {
      type: 'button',
      className: `wst-switch${isNone ? ' wst-none' : ''}`,
      title: isCurrent ? 'Current workspace' : isNone ? 'Switch to the tabs in this window that are in no workspace' : `Switch to ${workspace.name}`,
      onclick: async () => {
        if (isCurrent) return;
        popup.remove();
        await switchToWorkspace(workspace);
      },
    }, [
      workspaceAvatar(workspace),
      element('span', { className: 'wst-item-text' }, [
        element('span', { className: 'wst-item-title', textContent: workspace.name }),
        detail,
      ]),
      isCurrent ? icon('check', 'wst-current-mark') : null,
    ]);
    return element('div', { className: `wst-item wst-workspace${isCurrent ? ' wst-current' : ''}` }, [
      switchButton,
      element('span', { className: 'wst-controls' }, [sleepButton, wakeButton]),
    ]);
  }

  // ---- Preview views -----------------------------------------------------
  function tabLine(tab, detailText) {
    return element('div', { className: 'wst-tab-line', title: tab.url }, [
      favicon(tab),
      element('span', { className: 'wst-tab-title', textContent: tab.title || tab.url }),
      detailText ? element('span', { className: 'wst-item-detail', textContent: detailText }) : null,
    ]);
  }

  function groupBy(items, keyOf) {
    const groups = new Map();
    for (const item of items) {
      const key = keyOf(item);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return groups;
  }

  function resultView(popup, message, onBack) {
    showView(popup, {
      title: 'Done',
      onBack,
      body: [notice(message, [], 'wst-success')],
      footer: [button('Done', onBack, { variant: 'wst-primary' })],
    });
  }

  async function renderSortPreview(popup, { onBack = () => renderMain(popup) } = {}) {
    const moves = await planSort();
    const body = moves.length
      ? [...groupBy(moves, (move) => move.toName)].map(([toName, group]) => element('section', { className: 'wst-section' }, [
        element('h3', { className: 'wst-section-title wst-destination' }, [icon('arrow'), element('span', { textContent: `${toName} (${group.length})` })]),
        ...group.map((move) => tabLine(move.tab, `from ${move.fromName}`)),
      ]))
      : [element('div', { className: 'wst-empty' }, [
        icon('check', 'wst-ok'),
        element('p', { textContent: loadRules().length ? 'Every tab already matches its rule.' : 'No rules yet. Add a rule to say which sites go where.' }),
        loadRules().length ? null : button('Set up rules', () => renderRules(popup), { variant: 'wst-primary' }),
      ])];
    showView(popup, {
      title: moves.length ? `Move ${plural(moves.length, 'tab')}?` : 'Nothing to sort',
      onBack,
      body,
      footer: moves.length ? [
        button('Cancel', onBack),
        button(`Move ${plural(moves.length, 'tab')}`, async () => {
          setBusy(popup, true);
          const { movedCount, failedCount } = await applySort(moves);
          resultView(popup, `Moved ${plural(movedCount, 'tab')}.` + (failedCount ? ` ${failedCount} could not be moved (see console).` : ''), onBack);
        }, { variant: 'wst-primary' }),
      ] : [],
    });
  }

  async function renderDuplicatePreview(popup) {
    const onBack = () => renderMain(popup);
    const closures = await planDuplicateClose();
    showView(popup, {
      title: closures.length ? `Close ${plural(closures.length, 'duplicate')}?` : 'No duplicates',
      onBack,
      body: closures.length
        ? [
          element('p', { className: 'wst-hint', textContent: 'Same address in the same workspace. The active, pinned or loaded copy is kept.' }),
          ...[...groupBy(closures, (closure) => closure.workspaceName)].map(([workspaceName, group]) => section(workspaceName, group.map((closure) => tabLine(closure.tab)))),
        ]
        : [element('div', { className: 'wst-empty' }, [icon('check', 'wst-ok'), element('p', { textContent: 'No tab is open twice in the same workspace.' })])],
      footer: closures.length ? [
        button('Cancel', onBack),
        button(`Close ${plural(closures.length, 'tab')}`, async () => {
          setBusy(popup, true);
          resultView(popup, `Closed ${plural(await applyDuplicateClose(closures), 'duplicate tab')}.`, onBack);
        }, { variant: 'wst-primary wst-danger' }),
      ] : [],
    });
  }

  // ---- Rules editor ------------------------------------------------------
  // Edits apply as you type (unfinished rules are skipped when sorting). Each rule reads as
  // a sentence: "When [Site is] [youtube.com] move to [Media]", with a live count of the
  // open tabs it matches.
  async function renderRules(popup, { focusIndex, flash } = {}) {
    const [workspaces, entries, current] = await Promise.all([getWorkspaces(), getPageTabs(), getCurrentTab()]);
    const pages = entries.filter((entry) => isWebTab(entry.tab)).map((entry) => ({ ...entry, page: pageOf(entry.tab) }));
    const rules = loadRules();
    const states = rules.map((rule) => describeExpression(rule.expression));

    const suggestionsHost = element('div');
    const list = element('div', { className: 'wst-rule-list' });
    const flashHost = element('div', {}, [flash ?? null]);
    const commit = () => { saveRules(rules); renderSuggestions(); };

    const rerender = (options = {}) => renderRules(popup, options);

    const addAndShow = async (rule, workspace) => {
      rules.push(rule);
      saveRules(rules);
      rerender({ focusIndex: rules.length - 1, flash: await addedNotice(popup, rule, workspace) });
    };

    function renderSuggestions() {
      const sites = uncoveredSites(entries, rules);
      const currentSite = current && isWebTab(current.tab) ? siteOf(current.tab.url) : null;
      // The current tab's site goes first, whether or not it has the most tabs.
      if (currentSite) {
        const index = sites.findIndex((site) => site.host === currentSite.host);
        if (index > 0) sites.unshift(...sites.splice(index, 1));
      }
      const shown = sites.slice(0, 5);
      if (!shown.length) {
        suggestionsHost.replaceChildren();
        return;
      }
      suggestionsHost.replaceChildren(section('Quick add', shown.map((site) => {
        const isCurrent = currentSite?.host === site.host;
        return element('div', { className: 'wst-item wst-suggestion' }, [
          favicon(isCurrent ? current.tab : site.tabs[0]),
          element('span', { className: 'wst-item-text' }, [
            element('span', { className: 'wst-item-title', textContent: site.host }),
            element('span', { className: 'wst-item-detail', textContent: (isCurrent ? 'Current tab · ' : '') + `${plural(site.tabs.length, 'open tab')}` }),
          ]),
          quickAddControls({
            site: { host: site.host },
            workspaces,
            workspaceId: isCurrent ? current.workspaceId : site.workspaceId,
            compact: true,
            onAdd: addAndShow,
          }),
        ]);
      }), { hint: 'Sites you have open that no rule covers yet.' }));
    }

    function renderList() {
      list.replaceChildren();
      rules.forEach((rule, index) => list.append(ruleCard(index)));
      if (!rules.length) {
        list.append(element('div', { className: 'wst-empty' }, [
          element('p', { textContent: 'No rules yet. Pick a site under Quick add, or start from scratch with New rule.' }),
        ]));
      }
    }

    function ruleCard(index) {
      const rule = rules[index];
      const state = states[index];
      const card = element('div', { className: 'wst-rule' });
      const input = element('input', { type: 'text', spellcheck: false, value: state.kind === 'query' ? state.query : state.values[0] ?? '' });
      const baseExpression = () => (state.kind === 'query' ? state.query : buildExpression(state.kind, state.values));
      const recompose = () => { rule.expression = composeExpression(baseExpression(), state.excludes); };
      const preview = element('div', { className: 'wst-rule-preview' });
      const status = element('button', { type: 'button', className: 'wst-match' });
      const matchList = element('div', { className: 'wst-match-list', hidden: true });
      status.onclick = () => { matchList.hidden = !matchList.hidden; status.classList.toggle('wst-open', !matchList.hidden); };

      const update = () => {
        input.placeholder = RULE_KINDS[state.kind].placeholder;
        input.classList.toggle('wst-mono', state.kind === 'query');
        input.classList.remove('wst-invalid');
        preview.replaceChildren();
        preview.className = 'wst-rule-preview';
        let tree = null;
        try {
          tree = parseRuleExpression(rule.expression);
        } catch (error) {
          input.classList.add('wst-invalid');
          preview.classList.add('wst-error');
          preview.textContent = `${error.message} at character ${error.position + 1}`;
        }
        if (tree && (state.kind !== 'query' || state.excludes.some((text) => exclusionTerms(text).length))) {
          preview.append(element('span', { textContent: 'Saved as ' }), element('code', { textContent: rule.expression }));
        }

        const matching = tree ? pages.filter((entry) => evaluate(tree, entry.page)) : [];
        const hasWorkspace = Boolean(workspaceById(workspaces, rule.workspaceId));
        status.disabled = !matching.length;
        status.classList.remove('wst-warning');
        if (!rule.expression.trim()) {
          status.textContent = state.kind === 'site' ? 'Type a site, like youtube.com' : 'Type something to match';
        } else if (!hasWorkspace) {
          status.textContent = 'Choose a workspace';
          status.classList.add('wst-warning');
        } else {
          status.textContent = `Matches ${plural(matching.length, 'open tab')}`;
        }
        card.classList.toggle('wst-incomplete', !tree || !hasWorkspace);
        matchList.replaceChildren(...matching.slice(0, 10).map((entry) => tabLine(entry.tab)));
        if (matching.length > 10) matchList.append(element('p', { className: 'wst-hint', textContent: `and ${matching.length - 10} more` }));
        if (!matching.length) { matchList.hidden = true; status.classList.remove('wst-open'); }
      };

      const changed = () => { recompose(); update(); commit(); };

      // Puts what was typed into items[index]. A comma starts a new field, so typing or pasting
      // "a.com, b.com" gives two; the cursor follows the text after the comma.
      const editItem = (items, index, field, render) => {
        if (!field.value.trim()) field.value = ''; // the space in "a.com, b.com"
        if (!field.value.includes(',')) {
          items[index] = field.value;
        } else {
          const caretPart = field.value.slice(0, field.selectionStart).split(',').length - 1;
          const parts = field.value.split(',').map((text, part) => ({ text: text.trim(), hasCaret: part === caretPart }))
            .filter((part) => part.text || part.hasCaret);
          items.splice(index, 1, ...parts.map((part) => part.text));
          render(index + parts.findIndex((part) => part.hasCaret));
        }
        changed();
      };

      const itemRow = ({ label, value, placeholder, removeTitle, onInput, onRemove }) => {
        const field = element('input', { type: 'text', spellcheck: false, value, placeholder });
        field.oninput = () => onInput(field);
        return element('div', { className: 'wst-rule-line' }, [
          element('span', { className: 'wst-label', textContent: label }),
          element('div', { className: 'wst-item-field' }, [field, iconButton('trash', removeTitle, onRemove)]),
        ]);
      };

      // Sites or words: the first sits on the "When" line, the others get an "or" line each.
      const valueList = element('div', { className: 'wst-item-rows' });
      const removeValue = (valueIndex) => {
        state.values.splice(valueIndex, 1);
        changed();
        renderValues(Math.min(valueIndex, state.values.length - 1));
      };
      const removeFirstButton = iconButton('trash', 'Remove', () => removeValue(0));
      const addValueButton = button('Include', () => {
        if (!state.values.length) state.values.push('');
        state.values.push('');
        renderValues(state.values.length - 1);
      }, { variant: 'wst-link', iconName: 'plus', title: 'Match another site or word as well' });
      function renderValues(focusAt) {
        const isQuery = state.kind === 'query';
        input.value = isQuery ? state.query : state.values[0] ?? '';
        addValueButton.hidden = isQuery;
        removeFirstButton.hidden = isQuery || state.values.length < 2;
        valueList.replaceChildren(...(isQuery ? [] : state.values.slice(1)).map((value, offset) => itemRow({
          label: 'or',
          value,
          placeholder: RULE_KINDS[state.kind].placeholder,
          removeTitle: 'Remove',
          onInput: (field) => editItem(state.values, offset + 1, field, renderValues),
          onRemove: () => removeValue(offset + 1),
        })));
        if (focusAt !== undefined) [input, ...valueList.querySelectorAll('input')][focusAt]?.focus();
      }
      input.oninput = () => {
        if (state.kind === 'query') {
          state.query = input.value;
          changed();
        } else {
          editItem(state.values, 0, input, renderValues);
        }
      };
      renderValues();

      // Exclusions: one field each, "except [glance.draak.org] [x]", plus an Exclude button.
      const excludeList = element('div', { className: 'wst-item-rows' });
      const renderExcludes = (focusAt) => {
        excludeList.replaceChildren(...state.excludes.map((text, excludeIndex) => itemRow({
          label: 'except',
          value: text,
          placeholder: 'glance.draak.org',
          removeTitle: 'Remove exclusion',
          onInput: (field) => {
            // An inurl: or intitle: phrase keeps its commas.
            if (/^\s*(inurl|intitle):/i.test(field.value)) {
              state.excludes[excludeIndex] = field.value;
              changed();
            } else {
              editItem(state.excludes, excludeIndex, field, renderExcludes);
            }
          },
          onRemove: () => {
            state.excludes.splice(excludeIndex, 1);
            changed();
            renderExcludes();
          },
        })));
        if (focusAt !== undefined) excludeList.querySelectorAll('input')[focusAt]?.focus();
      };
      const excludeButton = button('Exclude', () => {
        state.excludes.push('');
        renderExcludes(state.excludes.length - 1);
      }, { variant: 'wst-link', iconName: 'plus', title: 'Skip a site (or an inurl:/intitle: term) that this rule would otherwise match' });
      renderExcludes();

      const kindSelect = selectBox(
        Object.entries(RULE_KINDS).map(([value, kind]) => ({ value, label: kind.label })),
        state.kind,
        (newKind) => {
          if (newKind === 'query') {
            state.query = baseExpression();
          } else if (state.kind === 'query') {
            const described = describeBase(state.query);
            state.values = described.kind === 'query' ? [] : described.values;
          }
          state.kind = newKind;
          changed();
          renderValues(0);
        },
        { className: 'wst-kind' },
      );

      const workspaceSelect = selectBox(workspaceOptions(workspaces), rule.workspaceId === undefined ? '' : String(rule.workspaceId), (value) => {
        rule.workspaceId = workspaceById(workspaces, value)?.id;
        update();
        commit();
      }, { placeholder: 'Choose workspace…', className: 'wst-target' });

      const move = (offset) => {
        const other = index + offset;
        [rules[index], rules[other]] = [rules[other], rules[index]];
        [states[index], states[other]] = [states[other], states[index]];
        saveRules(rules);
        renderList();
        list.children[other]?.querySelector('input')?.focus();
      };
      const upButton = iconButton('up', 'Move up: rules higher in the list win', () => move(-1));
      const downButton = iconButton('down', 'Move down', () => move(1));
      const deleteButton = iconButton('trash', 'Delete rule', () => {
        const [removed] = rules.splice(index, 1);
        const [removedState] = states.splice(index, 1);
        commit();
        renderList();
        flashHost.replaceChildren(notice('Rule deleted.', [button('Undo', () => {
          rules.splice(index, 0, removed);
          states.splice(index, 0, removedState);
          commit();
          renderList();
          flashHost.replaceChildren();
        }, { variant: 'wst-link' })]));
      });
      upButton.disabled = index === 0;
      downButton.disabled = index === rules.length - 1;

      card.append(
        element('div', { className: 'wst-rule-number', textContent: String(index + 1), title: 'Rules are checked top to bottom; the first match wins.' }),
        element('div', { className: 'wst-rule-main' }, [
          element('div', { className: 'wst-rule-line' }, [element('span', { className: 'wst-label', textContent: 'When' }), kindSelect, element('div', { className: 'wst-first-field' }, [input, removeFirstButton])]),
          valueList,
          excludeList,
          element('div', { className: 'wst-rule-line wst-item-add' }, [element('span'), element('div', {}, [addValueButton, excludeButton])]),
          element('div', { className: 'wst-rule-line' }, [element('span', { className: 'wst-label', textContent: 'move to' }), workspaceSelect, status]),
          preview,
          matchList,
        ]),
        element('div', { className: 'wst-rule-tools' }, [upButton, downButton, deleteButton]),
      );
      update();
      return card;
    }

    renderSuggestions();
    renderList();

    showView(popup, {
      title: 'Rules',
      onBack: () => renderMain(popup),
      wide: true,
      body: [
        flashHost,
        element('details', { className: 'wst-help' }, [
          element('summary', { textContent: 'How rules work' }),
          element('ul', {}, [
            element('li', { textContent: 'A rule sends tabs from a site (or with a word in their address or title) to a workspace.' }),
            element('li', { textContent: 'Nothing moves on its own: press Sort tabs to move open tabs that match.' }),
            element('li', { textContent: 'Use Include to add more sites or words, or paste a list separated by commas. Subdomains count too: youtube.com covers m.youtube.com.' }),
            element('li', { textContent: 'Rules are checked top to bottom and the first match wins, so put specific rules above general ones.' }),
            element('li', { textContent: 'Changes save as you type.' }),
          ]),
          element('details', { className: 'wst-syntax' }, [
            element('summary', { textContent: 'Advanced query syntax' }),
            element('pre', { textContent: SYNTAX_HELP }),
          ]),
        ]),
        suggestionsHost,
        section('Your rules', [list]),
      ],
      footer: [
        button('New rule', () => {
          rules.push({ workspaceId: undefined, expression: '' });
          states.push({ kind: 'site', values: [], query: '', excludes: [] });
          commit();
          renderList();
          list.lastElementChild?.querySelector('input')?.focus();
          list.lastElementChild?.scrollIntoView({ block: 'nearest' });
        }, { iconName: 'plus', variant: 'wst-start' }),
        button('Sort tabs now…', () => renderSortPreview(popup, { onBack: () => renderRules(popup) }), { variant: 'wst-primary' }),
      ],
    });

    if (focusIndex !== undefined) {
      const card = list.children[focusIndex];
      card?.classList.add('wst-highlight');
      card?.scrollIntoView({ block: 'nearest' });
      card?.querySelector('input')?.focus();
    }
  }

  // ---- Edit workspaces ---------------------------------------------------
  // Everything Vivaldi's workspace menu offers, through its own actions, so its store, prefs
  // and other windows stay in step. Delete opens Vivaldi's own confirmation dialog.
  // A draft ({ name, icon, emoji }) is a workspace being created; it survives re-renders.
  function nextWorkspaceName(workspaces) {
    const base = 'New Workspace';
    if (!workspaces.some((workspace) => workspace.name === base)) return base;
    const numbers = workspaces.map((workspace) => /^New Workspace (\d+)$/.exec(workspace.name)?.[1]).filter(Boolean).map(Number);
    return `${base} ${Math.max(1, ...numbers) + 1}`;
  }

  function iconPicker(api, { icon: currentIcon, emoji }, { onIcon, onEmoji }) {
    const grid = element('div', { className: 'wst-icon-grid' }, api.icons.map(({ index, svg }) => {
      const choice = element('button', {
        type: 'button',
        className: `wst-icon-choice${!emoji && svg === currentIcon ? ' wst-selected' : ''}`,
        title: 'Use this icon',
        onclick: () => onIcon(index, svg),
      }, [workspaceAvatar({ icon: svg }, 'wst-choice-glyph')]);
      choice.setAttribute('aria-label', `Icon ${index + 1}`);
      return choice;
    }));
    const emojiInput = element('input', { type: 'text', value: emoji ?? '', placeholder: 'none', maxLength: 8, className: 'wst-emoji-input' });
    emojiInput.setAttribute('aria-label', 'Emoji');
    emojiInput.onchange = () => onEmoji(emojiInput.value.trim() || undefined);
    emojiInput.onkeydown = (event) => { if (event.key === 'Enter') emojiInput.blur(); };
    return element('div', { className: 'wst-icon-picker' }, [
      api.icons.length ? grid : null,
      element('label', { className: 'wst-emoji-line' }, [
        element('span', { className: 'wst-label', textContent: api.icons.length ? 'or an emoji' : 'Emoji' }),
        emojiInput,
        element('span', { className: 'wst-item-detail', textContent: 'shown instead of the icon' }),
      ]),
    ]);
  }

  async function renderManage(popup, { create = false, draft = null, openIconFor = null, flash } = {}) {
    const api = vivaldiInternals();
    if (!api) return renderMain(popup);
    const { workspaceActions, dialogActions, workspaceStore } = api;
    const [workspaces, entries, windowId] = await Promise.all([getWorkspaces(), getPageTabs(), currentWindowId()]);
    let activeWindowById = null;
    try { activeWindowById = workspaceStore.getActiveWorkspaces?.() ?? null; } catch { /* optional */ }

    const randomIcon = () => {
      try { return workspaceStore.getRandomIcon?.() ?? api.icons[Math.floor(Math.random() * api.icons.length)]?.svg; } catch { return api.icons[0]?.svg; }
    };
    const freshDraft = () => ({ name: nextWorkspaceName(workspaces), icon: randomIcon(), emoji: undefined });
    if (create && !draft) draft = freshDraft();
    const rerender = (options = {}) => renderManage(popup, { draft, ...options });

    function manageItem(workspace, index) {
      let savedName = workspace.name;
      const nameInput = element('input', { type: 'text', value: savedName, spellcheck: false, className: 'wst-name-input' });
      nameInput.setAttribute('aria-label', 'Workspace name');
      nameInput.onchange = () => {
        const name = nameInput.value.trim();
        if (!name) { nameInput.value = savedName; return; }
        if (name === savedName) return;
        workspaceActions.setName(workspace.id, name);
        savedName = name;
        refreshButton();
      };
      nameInput.onkeydown = (event) => {
        if (event.key === 'Enter') nameInput.blur();
        if (event.key === 'Escape') { event.stopPropagation(); nameInput.value = savedName; nameInput.blur(); }
      };

      const pickerHost = element('div', { hidden: openIconFor !== workspace.id }, [iconPicker(api, workspace, {
        onIcon: (iconIndex) => { workspaceActions.setIcon(workspace.id, iconIndex); rerender({ openIconFor: workspace.id }); },
        onEmoji: (emoji) => { workspaceActions.setEmoji(workspace.id, emoji); rerender({ openIconFor: workspace.id }); },
      })]);
      const avatarButton = element('button', {
        type: 'button', className: 'wst-avatar-button', title: 'Change icon',
        onclick: () => { pickerHost.hidden = !pickerHost.hidden; },
      }, [workspaceAvatar(workspace)]);

      const move = (offset) => {
        const ids = workspaces.map((candidate) => candidate.id);
        [ids[index], ids[index + offset]] = [ids[index + offset], ids[index]];
        workspaceActions.setOrder(ids);
        rerender();
      };
      const upButton = iconButton('up', 'Move up', () => move(-1));
      const downButton = iconButton('down', 'Move down', () => move(1));
      upButton.disabled = index === 0;
      downButton.disabled = index === workspaces.length - 1;

      // Vivaldi won't delete a workspace that is open in another window.
      const openIn = activeWindowById?.get?.(workspace.id);
      const openElsewhere = openIn !== undefined && openIn !== windowId;
      const deleteButton = iconButton('trash', openElsewhere ? 'Open in another window; switch away from it there first' : `Delete ${savedName}…`, () => {
        popup.remove();
        dialogActions.showDeleteWorkspace(windowId, { workspaceId: workspace.id });
      });
      deleteButton.disabled = openElsewhere;

      const tabCount = entries.filter((entry) => entry.workspaceId === workspace.id).length;
      return element('div', { className: 'wst-manage-item' }, [
        element('div', { className: 'wst-manage-row' }, [
          avatarButton,
          nameInput,
          element('span', { className: 'wst-item-detail wst-manage-count', textContent: plural(tabCount, 'tab') }),
          upButton, downButton, deleteButton,
        ]),
        pickerHost,
      ]);
    }

    function draftItem() {
      const nameInput = element('input', { type: 'text', value: draft.name, spellcheck: false, className: 'wst-name-input', placeholder: 'Workspace name' });
      nameInput.setAttribute('aria-label', 'New workspace name');
      const createWorkspace = async () => {
        const name = nameInput.value.trim();
        if (!name || !(draft.icon || draft.emoji)) return;
        setBusy(popup, true);
        // Last argument: create in the background instead of switching to it, as Vivaldi does.
        const id = await workspaceActions.addWorkspace(name, draft.icon, draft.emoji, undefined, true);
        const created = { id, name, icon: draft.icon, emoji: draft.emoji };
        renderManage(popup, {
          flash: notice(`Created ${name}.`, [button('Switch to it', () => { popup.remove(); switchToWorkspace(created); }, { variant: 'wst-primary' })], 'wst-success'),
        });
      };
      const cancel = () => rerender({ draft: null });
      const createButton = button('Create', createWorkspace, { variant: 'wst-primary' });
      createButton.disabled = !draft.name.trim();
      nameInput.oninput = () => { draft.name = nameInput.value; createButton.disabled = !nameInput.value.trim(); };
      nameInput.onkeydown = (event) => {
        if (event.key === 'Enter') createWorkspace();
        if (event.key === 'Escape') { event.stopPropagation(); cancel(); }
      };

      const pickerHost = element('div', { hidden: openIconFor !== 'draft' }, [iconPicker(api, draft, {
        onIcon: (iconIndex, svg) => { draft.icon = svg; draft.emoji = undefined; rerender({ openIconFor: 'draft' }); },
        onEmoji: (emoji) => { draft.emoji = emoji; rerender({ openIconFor: 'draft' }); },
      })]);
      const avatarButton = element('button', {
        type: 'button', className: 'wst-avatar-button', title: 'Choose icon',
        onclick: () => { pickerHost.hidden = !pickerHost.hidden; },
      }, [workspaceAvatar(draft)]);

      return element('div', { className: 'wst-manage-item wst-draft' }, [
        element('div', { className: 'wst-manage-row' }, [avatarButton, nameInput, button('Cancel', cancel), createButton]),
        pickerHost,
      ]);
    }

    const newButton = button('New workspace', () => rerender({ draft: freshDraft() }), { iconName: 'plus', variant: 'wst-start' });
    newButton.disabled = Boolean(draft);
    showView(popup, {
      title: 'Edit workspaces',
      onBack: () => renderMain(popup),
      body: [
        flash ?? null,
        element('div', { className: 'wst-island wst-manage' }, [
          ...workspaces.map(manageItem),
          draft ? draftItem() : null,
          !workspaces.length && !draft ? element('p', { className: 'wst-hint', textContent: 'No workspaces yet.' }) : null,
        ]),
        element('p', { className: 'wst-hint wst-manage-hint', textContent: 'Click an icon to change it. A name saves when you press Enter or leave the field. Deleting asks first.' }),
      ],
      footer: [newButton, button('Done', () => renderMain(popup), { variant: 'wst-primary' })],
    });

    if (draft && openIconFor !== 'draft') {
      const input = popup.querySelector('.wst-draft .wst-name-input');
      input?.focus();
      input?.select();
      input?.scrollIntoView({ block: 'nearest' });
    }
  }

  // ---- Switching -----------------------------------------------------------
  // Preferred: Vivaldi's own setActiveWorkspace, which returns to the tab you last used
  // there, opens a start page in an empty workspace and focuses another window if the
  // workspace is open there. Fallback: drive Vivaldi's hidden picker (open it while
  // .wst-ghost hides it, then press the item, which Vivaldi handles on pointerup).
  const nativePicker = () => document.querySelector(NATIVE_PICKER_SELECTOR);
  const nativePickerItems = () => [...document.querySelectorAll('.WorkspacePopup-Items .workspace-item-wrapper:not(.this-window), .WorkspacePopup-Items .this-window')];

  function pressNativePicker() {
    const pickerButton = nativePicker()?.querySelector('button');
    if (!pickerButton) return false;
    pickerButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true }));
    return true;
  }

  async function waitFor(check, timeoutMs = 800) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const result = check();
      if (result || Date.now() > deadline) return result;
      await delay(30);
    }
  }

  function itemName(item) {
    return item.querySelector('.title p:not(.tab-count)')?.textContent.trim() ?? '';
  }

  async function switchViaNativePicker(workspace) {
    if (!pressNativePicker()) return false;
    let items = await waitFor(() => nativePickerItems().length && nativePickerItems(), 400);
    if (!items) {
      nativePicker()?.querySelector('button')?.click(); // older builds toggle on click
      items = await waitFor(() => nativePickerItems().length && nativePickerItems());
    }
    const target = !items ? null : workspace.id === undefined
      ? items.find((item) => item.classList.contains('this-window'))
      : items.find((item) => !item.classList.contains('this-window') && itemName(item) === workspace.name);
    if (!target) {
      if (items) pressNativePicker(); // close it again
      return false;
    }
    target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, isPrimary: true }));
    await waitFor(() => !document.querySelector('.WorkspacePopup'), 300);
    if (document.querySelector('.WorkspacePopup')) pressNativePicker();
    return true;
  }

  // Fallback without the picker: activate the tab last used in that workspace.
  async function switchViaTab(workspace) {
    const windowId = workspace.id === undefined ? await currentWindowId() : undefined;
    const tabs = await tabsInWorkspace(workspace.id, windowId);
    if (!tabs.length) return false;
    const [tab] = tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0) || (b.active ? 1 : 0) - (a.active ? 1 : 0));
    await chrome.tabs.update(tab.id, { active: true });
    return true;
  }

  async function switchViaVivaldi(workspace) {
    const pageActions = vivaldiInternals()?.pageActions;
    const windowId = pageActions ? await currentWindowId() : undefined;
    if (windowId === undefined) return false;
    await pageActions.setActiveWorkspace(windowId, workspace.id);
    return true;
  }

  async function switchToWorkspace(workspace) {
    try {
      if (await switchViaVivaldi(workspace)) return;
    } catch (error) {
      console.error(LOG_PREFIX, 'setActiveWorkspace failed, trying the workspace button', error);
    } finally {
      refreshButton();
    }
    document.documentElement.classList.add('wst-ghost');
    try {
      if (!(await switchViaNativePicker(workspace)) && !(await switchViaTab(workspace))) {
        console.warn(LOG_PREFIX, 'could not switch to workspace', workspace.name);
      }
    } catch (error) {
      console.error(LOG_PREFIX, 'switching workspace failed', error);
    } finally {
      await delay(50);
      document.documentElement.classList.remove('wst-ghost');
      refreshButton();
    }
  }

  // ---- Popup + toolbar button --------------------------------------------
  // The popup lives inside #browser so it inherits Vivaldi's theme variables, fonts and
  // .theme-dark/.theme-light classes, like the built-in Workspaces popup.
  function togglePopup(anchor) {
    const existing = document.getElementById(POPUP_ID);
    if (existing) { existing.remove(); return; }
    const popup = element('div', { id: POPUP_ID, className: 'wst-popup', tabIndex: -1 });
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-label', 'Workspace Tools');
    const rect = anchor.getBoundingClientRect();
    const tabBarSide = anchor.closest('.tabs-left') ? 'left' : anchor.closest('.tabs-right') ? 'right' : null;
    if (tabBarSide) {
      // Vertical tab bar: open beside it, top-aligned with the button.
      if (tabBarSide === 'left') popup.style.left = `${rect.right + 6}px`;
      else popup.style.right = `${window.innerWidth - rect.left + 6}px`;
      popup.style.top = `${Math.max(6, rect.top)}px`;
      popup.style.maxHeight = `${window.innerHeight - Math.max(6, rect.top) - 12}px`;
    } else {
      // Horizontal bar: open towards the middle of the window, above or below.
      if (rect.left + rect.width / 2 < window.innerWidth / 2) popup.style.left = `${Math.max(6, rect.left)}px`;
      else popup.style.right = `${Math.max(6, window.innerWidth - rect.right)}px`;
      if (rect.top > window.innerHeight / 2) {
        popup.style.bottom = `${window.innerHeight - rect.top + 6}px`;
        popup.style.maxHeight = `${rect.top - 12}px`;
      } else {
        popup.style.top = `${rect.bottom + 6}px`;
        popup.style.maxHeight = `${window.innerHeight - rect.bottom - 12}px`;
      }
    }
    (document.getElementById('browser') ?? document.body).append(popup);
    rulesReady.then(() => renderMain(popup));
  }

  document.addEventListener('mousedown', (event) => {
    const popup = document.getElementById(POPUP_ID);
    if (popup && !popup.contains(event.target) && !event.target.closest?.(`#${BUTTON_ID}`)) popup.remove();
  }, true);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') document.getElementById(POPUP_ID)?.remove();
  });

  // Where the button goes: in place of Vivaldi's workspace button, else in the address
  // bar, else floating bottom-right until the UI has loaded.
  function placement() {
    const picker = REPLACE_WORKSPACE_PICKER ? nativePicker() : null;
    if (picker) return { mode: 'picker', isPlaced: (wrapper) => wrapper.nextElementSibling === picker, place: (wrapper) => picker.before(wrapper) };
    const toolbar = document.querySelector('.toolbar-mainbar');
    if (toolbar) return { mode: 'toolbar', isPlaced: (wrapper) => wrapper.parentElement === toolbar, place: (wrapper) => toolbar.append(wrapper) };
    return { mode: 'floating', isPlaced: (wrapper) => wrapper.parentElement === document.body, place: (wrapper) => document.body.append(wrapper) };
  }

  // Vivaldi's React UI re-renders toolbars, so re-attach whenever the button disappears.
  // It uses Vivaldi's own .button-toolbar markup (and in picker mode the picker's classes),
  // so it picks up the native size, hover and theme.
  function mountButton() {
    const target = placement();
    let wrapper = document.getElementById(BUTTON_ID);
    if (wrapper && wrapper.dataset.mode === target.mode && target.isPlaced(wrapper)) return;
    if (!wrapper) {
      const toolbarButton = element('button', { type: 'button', title: 'Workspace Tools', className: 'ToolbarButton-Button' });
      toolbarButton.setAttribute('aria-label', 'Workspace Tools');
      toolbarButton.addEventListener('click', (event) => { event.stopPropagation(); togglePopup(toolbarButton); });
      wrapper = element('div', { id: BUTTON_ID }, [toolbarButton]);
    }
    wrapper.dataset.mode = target.mode;
    document.documentElement.classList.toggle('wst-replace-picker', target.mode === 'picker');
    wrapper.className = target.mode === 'picker'
      ? `${nativePicker().className.replace(/\bworkspace-anchor\b/g, '')} wst-picker`.replace(/\s+/g, ' ').trim()
      : target.mode === 'toolbar' ? 'button-toolbar wst-in-toolbar' : 'button-toolbar wst-floating';
    target.place(wrapper);
    refreshButton();
  }

  // In picker mode the button shows the current workspace, like Vivaldi's.
  let refreshQueued = false;
  async function refreshButton() {
    if (refreshQueued) return;
    refreshQueued = true;
    await delay(50);
    refreshQueued = false;
    const wrapper = document.getElementById(BUTTON_ID);
    const toolbarButton = wrapper?.querySelector('button');
    if (!toolbarButton) return;
    if (wrapper.dataset.mode !== 'picker') {
      if (!toolbarButton.querySelector('.wst-glyph')) toolbarButton.replaceChildren(icon('app', 'button-icon'));
      toolbarButton.title = 'Workspace Tools';
      return;
    }
    const [workspaces, current] = await Promise.all([getWorkspaces(), getCurrentTab()]);
    const workspace = workspaceById(workspaces, current?.workspaceId);
    const name = workspace?.name ?? 'No workspace';
    const key = `${name}|${workspace?.emoji ?? ''}|${(workspace?.icon ?? '').length}`;
    if (toolbarButton.dataset.key === key) return;
    toolbarButton.dataset.key = key;
    toolbarButton.title = `${name} · Workspace Tools`;
    toolbarButton.replaceChildren(
      workspace ? workspaceAvatar(workspace, 'button-icon wst-button-avatar') : icon('app', 'button-icon'),
      element('span', { className: 'button-title wst-button-title', textContent: name }),
      icon('down', 'wst-button-arrow'),
    );
  }

  chrome.tabs.onActivated?.addListener(() => refreshButton());
  chrome.tabs.onUpdated?.addListener((tabId, change) => { if (change.vivExtData !== undefined) refreshButton(); });

  // Values mirror Vivaldi 8.3's common.css (WorkspacePopup, dialog-footer, FormButton,
  // inputs) and use its theme variables, so the popup follows the active theme.
  const P = `#${POPUP_ID}`;
  const style = element('style', { textContent: `
    #${BUTTON_ID}.wst-floating { position: fixed; right: 12px; bottom: 12px; z-index: 99999; }
    #${BUTTON_ID}.wst-floating > button { width: 34px; height: 34px; border: 0; border-radius: var(--radius, 4px);
      display: flex; align-items: center; justify-content: center; color: var(--colorFg, #eee);
      background: var(--colorBg, #333); box-shadow: 0 0 0 1px rgba(0,0,0,.1), 0 3px 10px rgba(0,0,0,.3); cursor: pointer; }
    #${BUTTON_ID} .wst-glyph { display: flex; }
    html.wst-replace-picker ${NATIVE_PICKER_SELECTOR} { display: none !important; }
    html.wst-ghost .WorkspacePopup, html.wst-ghost .button-popup:has(.WorkspacePopup) { opacity: 0 !important; pointer-events: none !important; }
    #${BUTTON_ID}.wst-picker > button { display: flex; align-items: center; gap: 6px; max-width: 200px; padding: 0 6px; border: 0;
      background: transparent; color: inherit; cursor: pointer; }
    #${BUTTON_ID}.wst-picker > button:hover { background-color: var(--colorBgDark); }
    #${BUTTON_ID} .wst-button-avatar { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex: 0 0 16px; font-size: 14px; line-height: 1; }
    #${BUTTON_ID} .wst-masked .wst-mask, #${POPUP_ID} .wst-masked .wst-mask { display: block; width: 16px; height: 16px; background-color: currentColor; }
    #${BUTTON_ID} .wst-button-title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; min-width: 0; }
    #${BUTTON_ID} .wst-button-arrow { opacity: .6; margin-left: auto; }
    #${BUTTON_ID} .wst-button-arrow svg { width: 12px; height: 12px; }
    .tabs-left #${BUTTON_ID}.wst-picker > button, .tabs-right #${BUTTON_ID}.wst-picker > button { max-width: none; width: 100%; }

    ${P} { position: fixed; z-index: 1000; display: flex; flex-direction: column; width: 360px; max-width: calc(100vw - 12px);
      color: var(--colorFg, #eee); background-color: var(--colorBgIntense, #2b2b2b); border-radius: var(--radiusCap, var(--radius, 6px));
      box-shadow: 0 0 0 1px rgba(0,0,0,.1), 0 3px 10px rgba(0,0,0,.3); overflow: hidden; font-size: 13px; line-height: 1.3;
      animation: wst-in 120ms ease-out; }
    .theme-dark ${P} { background-color: var(--colorBgDark, #222); }
    ${P}.wst-wide { width: 600px; }
    ${P}:focus-visible { outline: none; }
    @keyframes wst-in { from { opacity: 0; transform: translateY(-4px); } }
    ${P} *, ${P} *::before, ${P} *::after { box-sizing: border-box; }
    ${P} :focus-visible { outline: 2px solid var(--colorHighlightBg, #3d78e0); outline-offset: -1px; }
    ${P} p { margin: 0; }
    ${P} .wst-glyph { display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; }
    ${P} .wst-glyph svg { display: block; }

    ${P} .wst-header { display: flex; align-items: center; gap: 6px; padding: 9px 12px 6px; flex: 0 0 auto; }
    ${P} .wst-header h2 { margin: 0; font-size: 14px; font-weight: 600; flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    ${P} .wst-header-icon { width: 24px; height: 24px; color: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-body { flex: 1 1 auto; overflow-y: auto; padding: 0 6px 6px; }
    ${P} .wst-footer { display: flex; justify-content: flex-end; gap: 6px; padding: 12px; flex: 0 0 auto;
      background-color: var(--colorBg, #2b2b2b); border-top: 1px solid var(--colorBgDark, #222); }
    ${P} .wst-footer .wst-start { margin-right: auto; }

    ${P} .wst-section { margin-top: 6px; }
    ${P} .wst-section-title { display: flex; align-items: center; gap: 6px; margin: 12px 6px 6px; font-size: 11.5px; font-weight: 600;
      color: var(--colorFgFaded, rgba(255,255,255,.7)); }
    ${P} .wst-destination { color: var(--colorFg, #eee); font-size: 13px; }
    ${P} .wst-hint, ${P} .wst-item-detail { font-size: 11.5px; color: var(--colorFgFadedMost, rgba(255,255,255,.5)); }
    ${P} .wst-section > .wst-hint { margin: -2px 6px 6px; }
    ${P} .wst-label { color: var(--colorFgFaded, rgba(255,255,255,.7)); white-space: nowrap; }

    /* Rows: same geometry as .WorkspacePopup-Items .workspace-item-wrapper */
    ${P} .wst-item { display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px; border: 0; border-radius: var(--radius, 4px);
      background: transparent; color: inherit; font: inherit; text-align: left; }
    ${P} .wst-menu-row { cursor: pointer; }
    ${P} .wst-menu-row:hover:not(:disabled), ${P} .wst-workspace:hover { background-color: var(--colorBg, rgba(255,255,255,.06)); }
    ${P} .wst-menu-row:disabled { opacity: .5; cursor: default; }
    ${P} .wst-item-icon, ${P} .wst-avatar { width: 28px; height: 28px; border-radius: var(--radius, 4px); color: var(--colorFgFaded, rgba(255,255,255,.7)); }
    ${P} .wst-avatar { display: inline-flex; align-items: center; justify-content: center; font-size: 16px; font-family: emoji; flex: 0 0 auto; }
    ${P} .wst-item-text { display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; }
    ${P} .wst-item-title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    ${P} .wst-item-chevron { color: var(--colorFgFadedMost, rgba(255,255,255,.5)); }
    ${P} .wst-badge { min-width: 18px; height: 18px; padding: 0 5px; border-radius: var(--radiusRound, 9px); font-size: 11px; font-weight: 600;
      display: inline-flex; align-items: center; justify-content: center;
      color: var(--colorHighlightFg, #fff); background: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-island { display: flex; flex-direction: column; gap: 2px; margin-bottom: 6px; padding: 3px; border-radius: var(--radius, 4px);
      background-color: var(--colorBg, rgba(255,255,255,.06)); }
    ${P} .wst-island > .wst-hint { padding: 6px; }
    ${P} .wst-section-title .wst-section-action { margin-left: auto; font-size: 12px; font-weight: 400; }
    ${P} .wst-new .wst-avatar, ${P} .wst-new .wst-item-title { color: var(--colorFgFaded, rgba(255,255,255,.7)); }
    ${P} .wst-new:hover .wst-avatar, ${P} .wst-new:hover .wst-item-title { color: var(--colorFg, #eee); }
    ${P} .wst-none .wst-avatar { opacity: .6; }

    /* Edit workspaces */
    ${P} .wst-manage { gap: 0; }
    ${P} .wst-manage-item + .wst-manage-item { border-top: 1px solid var(--colorBgDark, rgba(0,0,0,.12)); }
    .theme-dark ${P} .wst-manage-item + .wst-manage-item { border-top-color: var(--colorBgLighter, rgba(255,255,255,.06)); }
    ${P} .wst-manage-row { display: flex; align-items: center; gap: 4px; padding: 4px; }
    ${P} .wst-name-input { flex: 1 1 auto; }
    ${P} .wst-manage-count { flex: 0 0 auto; margin: 0 4px; }
    ${P} .wst-avatar-button { display: inline-flex; flex: 0 0 auto; padding: 0; border: 0; border-radius: var(--radius, 4px); background: transparent;
      color: inherit; cursor: pointer; }
    ${P} .wst-avatar-button:hover { background-color: var(--colorBgDark, rgba(0,0,0,.12)); }
    .theme-dark ${P} .wst-avatar-button:hover { background-color: var(--colorBgLighter, rgba(255,255,255,.08)); }
    ${P} .wst-icon-picker { display: flex; flex-direction: column; gap: 6px; padding: 2px 6px 9px 36px; }
    ${P} .wst-icon-grid { display: grid; grid-template-columns: repeat(auto-fill, 28px); gap: 2px; }
    ${P} .wst-icon-choice { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 0;
      border-radius: var(--radius, 4px); background: transparent; color: var(--colorFgFaded, rgba(255,255,255,.7)); cursor: pointer; }
    ${P} .wst-icon-choice:hover { background-color: var(--colorBgDark, rgba(0,0,0,.12)); color: var(--colorFg, #eee); }
    .theme-dark ${P} .wst-icon-choice:hover { background-color: var(--colorBgLighter, rgba(255,255,255,.08)); }
    ${P} .wst-icon-choice.wst-selected { background-color: var(--colorHighlightBgAlpha, rgba(61,120,224,.18)); color: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-emoji-line { display: flex; align-items: center; gap: 6px; }
    ${P} input[type=text].wst-emoji-input { width: 64px; font-family: emoji, inherit; text-align: center; }
    ${P} .wst-manage-hint { margin: 0 6px; }
    ${P} .wst-island .wst-workspace:hover { background-color: var(--colorBgDark, rgba(0,0,0,.12)); }
    .theme-dark ${P} .wst-island .wst-workspace:hover { background-color: var(--colorBgLighter, rgba(255,255,255,.06)); }
    ${P} .wst-island .wst-current { background-color: var(--colorHighlightBgAlpha, rgba(61,120,224,.18)); }
    ${P} .wst-island .wst-current:hover { background-color: var(--colorHighlightBgAlpha, rgba(61,120,224,.18)); }
    ${P} .wst-workspace { padding: 0; gap: 0; }
    ${P} .wst-switch { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; padding: 6px; border: 0; border-radius: var(--radius, 4px);
      background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
    ${P} .wst-current .wst-switch { cursor: default; }
    ${P} .wst-current-mark { color: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-controls { padding-right: 6px; }
    ${P} .wst-masked { display: inline-flex; align-items: center; justify-content: center; }
    ${P} .wst-current .wst-item-title { font-weight: 600; }
    ${P} .wst-current .wst-avatar { color: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-controls { display: flex; gap: 2px; }

    /* Buttons: .FormButton look; primary is Vivaldi's outlined highlight button */
    ${P} .wst-button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 28px; padding: 0 12px;
      flex: 0 0 auto; border: 1px solid var(--colorBorder, #555); border-radius: var(--radius, 4px); color: var(--colorFg, #eee); font: inherit;
      white-space: nowrap; cursor: pointer; user-select: none;
      background-image: linear-gradient(var(--colorBgLightIntense, #3a3a3a), var(--colorBgDark, #2a2a2a)); }
    ${P} .wst-button:hover:not(:disabled) { background-image: linear-gradient(var(--colorBg, #333), var(--colorBg, #333)); }
    ${P} .wst-button:active:not(:disabled) { background-image: linear-gradient(var(--colorBgDark, #222), var(--colorBgDark, #222)); }
    ${P} .wst-button:disabled { opacity: .65; pointer-events: none; }
    ${P} .wst-button.wst-primary { color: var(--colorHighlightBg, #3d78e0); border-color: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-button.wst-primary:hover:not(:disabled) { color: var(--colorHighlightFg, #fff); background: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-button.wst-danger { color: var(--colorErrorBg, #e5484d); border-color: var(--colorErrorBg, #e5484d); }
    ${P} .wst-button.wst-danger:hover:not(:disabled) { color: var(--colorErrorFg, #fff); background: var(--colorErrorBg, #e5484d); }
    ${P} .wst-icon-button { width: 26px; height: 26px; padding: 0; border-color: transparent; background: transparent;
      color: var(--colorFgFaded, rgba(255,255,255,.7)); }
    ${P} .wst-icon-button:hover:not(:disabled) { background: var(--colorBgDark, rgba(0,0,0,.2)); color: var(--colorFg, #eee); }
    .theme-dark ${P} .wst-icon-button:hover:not(:disabled) { background: var(--colorBgLighter, rgba(255,255,255,.08)); }
    ${P} .wst-icon-button:disabled { opacity: .35; }
    ${P} .wst-link { height: auto; padding: 0 2px; border: 0; background: none; color: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-link:hover:not(:disabled) { background: none; text-decoration: underline; }

    /* Fields: Vivaldi's 28px inputs and selects */
    ${P} input[type=text] { height: 28px; min-width: 0; padding: 0 max(6px, var(--radiusCap, 6px)); font: inherit; color: var(--colorFg, #eee);
      background-color: var(--colorBgIntense, #1e1e1e); border: 1px solid var(--colorBorder, #555); border-radius: var(--radius, 4px);
      box-shadow: 0 1px 2px rgba(0,0,0,.1) inset; }
    ${P} input[type=text]:focus { outline: 2px solid var(--colorHighlightBg, #3d78e0); outline-offset: -1px; border-color: transparent; }
    ${P} input::placeholder { color: inherit; opacity: .5; }
    ${P} input.wst-mono { font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
    ${P} input.wst-invalid { border-color: var(--colorErrorBg, #e5484d); }
    ${P} .wst-select { position: relative; display: inline-flex; min-width: 0; flex: 0 1 auto; }
    ${P} .wst-select select { appearance: none; width: 100%; height: 28px; padding: 0 26px 0 max(6px, var(--radiusCap, 6px)); font: inherit;
      color: var(--colorFg, #eee); background-color: var(--colorBgIntense, #1e1e1e); border: 1px solid var(--colorBorder, #555);
      border-radius: var(--radius, 4px); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; cursor: pointer; }
    ${P} .wst-select::after { content: ''; position: absolute; right: 6px; top: 6px; width: 16px; height: 16px; pointer-events: none;
      background-color: currentColor; opacity: .7;
      -webkit-mask: url('data:image/svg+xml,<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M8.5 11 4.866 7.366A.8.8 0 0 1 5.43 6h6.138a.8.8 0 0 1 .565 1.366L8.5 11Z"/></svg>') center / 16px no-repeat; }
    .theme-dark ${P} .wst-select select, .theme-dark ${P} input[type=text] { background-color: var(--colorBg, #2b2b2b); }

    /* Current-site card */
    ${P} .wst-card { display: flex; flex-direction: column; gap: 9px; margin: 0 0 6px; padding: 12px; border-radius: var(--radius, 4px);
      background-color: var(--colorBg, rgba(255,255,255,.06)); }
    ${P} .wst-card-muted { flex-direction: row; align-items: center; color: var(--colorFgFaded, rgba(255,255,255,.7)); }
    ${P} .wst-card-head { display: flex; align-items: center; gap: 9px; }
    ${P} .wst-card-title { display: flex; flex-direction: column; min-width: 0; }
    ${P} .wst-card-title strong { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    ${P} .wst-favicon { width: 16px; height: 16px; flex: 0 0 16px; color: var(--colorFgFaded, rgba(255,255,255,.7)); }
    ${P} .wst-quick { display: flex; flex-direction: column; gap: 6px; }
    ${P} .wst-quick > .wst-select { width: 100%; }
    ${P} .wst-quick-row { display: flex; align-items: center; gap: 6px; }
    ${P} .wst-quick-row .wst-select { flex: 1 1 auto; }
    ${P} .wst-suggestion .wst-quick-row { flex: 0 0 230px; }
    ${P} .wst-covered { display: flex; align-items: center; gap: 6px; }
    ${P} .wst-ok { color: var(--colorSuccessBg, #3fb950); }

    ${P} .wst-notice { display: flex; align-items: center; gap: 9px; margin: 0 0 6px; padding: 9px 12px; border-radius: var(--radius, 4px);
      background-color: var(--colorHighlightBgAlpha, rgba(61,120,224,.2)); }
    ${P} .wst-notice.wst-success { background-color: color-mix(in srgb, var(--colorSuccessBg, #3fb950) 18%, transparent); }
    ${P} .wst-notice-text { flex: 1; }

    ${P} .wst-empty { display: flex; flex-direction: column; align-items: center; gap: 9px; padding: 18px 12px; text-align: center;
      color: var(--colorFgFaded, rgba(255,255,255,.7)); }
    ${P} .wst-tab-line { display: flex; align-items: center; gap: 9px; padding: 4px 6px; border-radius: var(--radius, 4px); min-width: 0; }
    ${P} .wst-tab-title { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }

    /* Rules */
    ${P} .wst-help { margin: 0 6px; padding: 9px 12px; border-radius: var(--radius, 4px); background-color: var(--colorBg, rgba(255,255,255,.06)); }
    ${P} .wst-help summary { cursor: pointer; font-weight: 600; }
    ${P} .wst-help ul { margin: 6px 0 0; padding-left: 18px; color: var(--colorFgFaded, rgba(255,255,255,.7)); }
    ${P} .wst-help li { margin: 3px 0; }
    ${P} .wst-syntax { margin-top: 6px; }
    ${P} .wst-syntax summary { font-weight: 400; color: var(--colorFgFaded, rgba(255,255,255,.7)); }
    ${P} .wst-syntax pre { margin: 6px 0 0; padding: 9px; font: 12px ui-monospace, Consolas, monospace; white-space: pre-wrap;
      background: var(--colorBgDark, rgba(0,0,0,.2)); border-radius: var(--radius, 4px); }
    ${P} .wst-rule-list { display: flex; flex-direction: column; gap: 6px; }
    ${P} .wst-rule { display: flex; gap: 9px; padding: 9px; border-radius: var(--radius, 4px); background-color: var(--colorBg, rgba(255,255,255,.06));
      border: 1px solid transparent; transition: border-color 300ms; }
    ${P} .wst-rule.wst-highlight { border-color: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-rule.wst-incomplete .wst-rule-number { background: transparent; color: var(--colorFgFadedMost, rgba(255,255,255,.5));
      box-shadow: inset 0 0 0 1px var(--colorBorder, #555); }
    ${P} .wst-rule-number { flex: 0 0 22px; height: 22px; margin-top: 3px; border-radius: var(--radiusRound, 11px); font-size: 11.5px; font-weight: 600;
      display: flex; align-items: center; justify-content: center; color: var(--colorHighlightFg, #fff); background: var(--colorHighlightBg, #3d78e0); }
    ${P} .wst-rule-main { flex: 1 1 auto; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
    ${P} .wst-rule-line { display: grid; grid-template-columns: 52px 150px 1fr; gap: 6px; align-items: center; }
    ${P} .wst-rule-line .wst-label { text-align: right; }
    ${P} .wst-rule-line .wst-select { width: 100%; }
    ${P} .wst-item-rows { display: contents; }
    ${P} .wst-first-field, ${P} .wst-item-field { display: flex; gap: 4px; align-items: center; min-width: 0; }
    ${P} .wst-item-field { grid-column: 2 / 4; }
    ${P} .wst-first-field input, ${P} .wst-item-field input { flex: 1 1 auto; min-width: 0; }
    ${P} .wst-item-add { margin-top: -4px; }
    ${P} .wst-item-add > div { grid-column: 2 / 4; display: flex; gap: 12px; }
    ${P} .wst-item-add .wst-link { display: inline-flex; gap: 3px; align-items: center; font-size: 12px; }
    ${P} .wst-item-add .wst-link[hidden], ${P} .wst-first-field .wst-icon-button[hidden] { display: none; }
    ${P} .wst-rule-tools { display: flex; flex-direction: column; gap: 0; }
    ${P} .wst-rule-preview { padding-left: 58px; font-size: 11.5px; color: var(--colorFgFadedMost, rgba(255,255,255,.5)); }
    ${P} .wst-rule-preview:empty { display: none; }
    ${P} .wst-rule-preview code { font: 11.5px ui-monospace, Consolas, monospace; }
    ${P} .wst-rule-preview.wst-error { color: var(--colorErrorBg, #e5484d); }
    ${P} .wst-match { justify-self: start; border: 0; padding: 2px 6px; border-radius: var(--radius, 4px); background: none; font: inherit;
      font-size: 11.5px; color: var(--colorFgFaded, rgba(255,255,255,.7)); cursor: pointer; }
    ${P} .wst-match:hover:not(:disabled) { background: var(--colorBgDark, rgba(0,0,0,.2)); }
    ${P} .wst-match:not(:disabled)::after { content: ' ▸'; }
    ${P} .wst-match.wst-open::after { content: ' ▾'; }
    ${P} .wst-match:disabled { cursor: default; }
    ${P} .wst-match.wst-warning { color: var(--colorWarningBg, #d29922); }
    ${P} .wst-match-list { margin-left: 52px; padding: 3px; border-radius: var(--radius, 4px); background: var(--colorBgDark, rgba(0,0,0,.15)); }
    .theme-dark ${P} .wst-match-list { background: var(--colorBgDarker, rgba(0,0,0,.25)); }
    ${P} .wst-match-list .wst-hint { padding: 2px 6px; }
  ` });
  document.head.append(style);

  mountButton();
  new MutationObserver(mountButton).observe(document.body, { childList: true, subtree: true });
})();
