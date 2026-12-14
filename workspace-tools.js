// Vivaldi Workspace Tools - UI mod, loaded by window.html (see install.ps1).
// Adds a toolbar button with:
//   - "Sort tabs into workspaces": on-demand version of Workspace Rules, with a preview.
//   - "Edit rules": rule editor; rules live in localStorage, so edits apply without a restart.
//   - "Close duplicate tabs": same URL in the same workspace, with a preview.
//   - Per workspace: Sleep (discard all tabs) and Wake (reload sleeping tabs in small batches).
// Relies on Vivaldi-private APIs (vivaldi.prefs, vivaldi.tabsPrivate); verified on 8.3.
(() => {
  'use strict';

  // ---- Settings ----------------------------------------------------------
  const WAKE_BATCH_SIZE = 3;      // tabs loading at the same time when waking
  const WAKE_TIMEOUT_MS = 20000;  // give up waiting on one tab after this, move on
  const RULES_STORAGE_KEY = 'workspace-tools.rules.v1';
  const BUTTON_ID = 'wst-button';
  const POPUP_ID = 'wst-popup';
  const LOG_PREFIX = '[workspace-tools]';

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

  async function getWorkspaces() {
    const list = await getPrefValue('vivaldi.workspaces.list');
    return Array.isArray(list) ? list : [];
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

  async function tabsInWorkspace(workspaceId) {
    return (await getPageTabs()).filter((entry) => entry.workspaceId === workspaceId).map((entry) => entry.tab);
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
  // localStorage of Vivaldi's UI page: survives restarts and is read on every Sort,
  // so saving in the editor takes effect immediately.
  // Shape: [{ workspaceId, expression }], ordered; first match wins.
  function loadRules() {
    try {
      const stored = JSON.parse(localStorage.getItem(RULES_STORAGE_KEY));
      if (Array.isArray(stored)) return stored;
    } catch { /* corrupt or missing: start empty */ }
    return [];
  }

  function saveRules(rules) {
    localStorage.setItem(RULES_STORAGE_KEY, JSON.stringify(rules.map(({ workspaceId, expression }) => ({ workspaceId, expression }))));
  }

  function compileRules(rules) {
    const compiled = [];
    for (const rule of rules) {
      try {
        const tree = parseRuleExpression(rule.expression);
        if (tree) compiled.push({ workspaceId: rule.workspaceId, tree });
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
  async function sleepWorkspace(workspaceId) {
    let sleptCount = 0;
    for (const tab of await tabsInWorkspace(workspaceId)) {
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
  async function wakeWorkspace(workspaceId, onProgress) {
    const sleepingTabs = (await tabsInWorkspace(workspaceId)).filter((tab) => tab.discarded);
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

  // ---- UI helpers --------------------------------------------------------
  function element(tag, properties = {}, children = []) {
    const node = document.createElement(tag);
    Object.assign(node, properties);
    node.append(...children);
    return node;
  }

  function button(label, onClick, extraClass = '') {
    return element('button', { textContent: label, className: `wst-action ${extraClass}`.trim(), onclick: onClick });
  }

  function setBusy(popup, isBusy) {
    for (const node of popup.querySelectorAll('button, input, select')) node.disabled = isBusy;
  }

  function resultView(popup, message) {
    popup.replaceChildren(
      element('div', { className: 'wst-title', textContent: message }),
      element('div', { className: 'wst-actions' }, [button('Back', () => renderMain(popup))]),
    );
  }

  // ---- Main view ---------------------------------------------------------
  async function renderMain(popup) {
    popup.classList.remove('wst-wide-popup');
    const ruleCount = loadRules().length;
    popup.replaceChildren(
      element('div', { className: 'wst-title', textContent: 'Workspace tools' }),
      element('div', { className: 'wst-split' }, [
        button('Sort tabs into workspaces…', () => renderSortPreview(popup), 'wst-grow'),
        button(`Rules (${ruleCount})`, () => renderRules(popup)),
      ]),
      button('Close duplicate tabs…', () => renderDuplicatePreview(popup), 'wst-wide'),
      element('div', { className: 'wst-separator' }),
    );

    const entries = await getPageTabs();
    for (const workspace of await getWorkspaces()) {
      const tabs = entries.filter((entry) => entry.workspaceId === workspace.id).map((entry) => entry.tab);
      const awakeCount = tabs.filter((tab) => !tab.discarded).length;
      const status = element('span', { className: 'wst-count', textContent: `${awakeCount}/${tabs.length} awake` });

      const sleepButton = button('Sleep', async () => {
        setBusy(popup, true);
        status.textContent = 'sleeping…';
        await sleepWorkspace(workspace.id);
        renderMain(popup);
      });
      const wakeButton = button('Wake', async () => {
        setBusy(popup, true);
        await wakeWorkspace(workspace.id, (doneCount, totalCount) => { status.textContent = `waking ${doneCount}/${totalCount}`; });
        renderMain(popup);
      });
      sleepButton.disabled = awakeCount === 0;
      wakeButton.disabled = awakeCount === tabs.length;

      popup.append(element('div', { className: 'wst-row' }, [
        element('span', { className: 'wst-name', textContent: workspace.name }),
        status, sleepButton, wakeButton,
      ]));
    }
  }

  // ---- Preview views -----------------------------------------------------
  function renderPreview(popup, { title, emptyTitle, lines, confirmLabel, onConfirm }) {
    const list = element('div', { className: 'wst-list' });
    for (const line of lines) list.append(element('div', { className: 'wst-line', title: line.title, textContent: line.text }));
    const actions = element('div', { className: 'wst-actions' }, [button('Back', () => renderMain(popup))]);
    if (lines.length) {
      actions.append(button(confirmLabel, async () => {
        setBusy(popup, true);
        resultView(popup, await onConfirm());
      }, 'wst-primary'));
    }
    popup.replaceChildren(element('div', { className: 'wst-title', textContent: lines.length ? title : emptyTitle }), list, actions);
  }

  async function renderSortPreview(popup) {
    const moves = await planSort();
    renderPreview(popup, {
      title: `Move ${moves.length} tab(s)?`,
      emptyTitle: loadRules().length ? 'Nothing to move' : 'No rules yet - add some under Rules',
      lines: moves.map((move) => ({ title: move.tab.url, text: `${move.fromName} → ${move.toName}: ${move.tab.title || move.tab.url}` })),
      confirmLabel: `Move ${moves.length}`,
      onConfirm: async () => {
        const { movedCount, failedCount } = await applySort(moves);
        return `Moved ${movedCount} tab(s)` + (failedCount ? `, ${failedCount} failed (see console)` : '');
      },
    });
  }

  async function renderDuplicatePreview(popup) {
    const closures = await planDuplicateClose();
    renderPreview(popup, {
      title: `Close ${closures.length} duplicate tab(s)?`,
      emptyTitle: 'No duplicates',
      lines: closures.map((closure) => ({ title: closure.tab.url, text: `${closure.workspaceName}: ${closure.tab.title || closure.tab.url}` })),
      confirmLabel: `Close ${closures.length}`,
      onConfirm: async () => `Closed ${await applyDuplicateClose(closures)} duplicate tab(s)`,
    });
  }

  // ---- Rules editor ------------------------------------------------------
  // Edits a draft copy; nothing is stored until Save. Each row shows live how many
  // open tabs its expression matches (hover for titles), or the syntax error.
  async function renderRules(popup) {
    popup.classList.add('wst-wide-popup');
    const workspaces = await getWorkspaces();
    const pages = (await getPageTabs()).filter((entry) => isWebTab(entry.tab)).map((entry) => ({ tab: entry.tab, page: pageOf(entry.tab) }));
    const draft = loadRules().map((rule) => ({ ...rule }));
    const list = element('div', { className: 'wst-rules' });
    const message = element('div', { className: 'wst-message' });

    const renderRows = () => {
      list.replaceChildren();
      draft.forEach((rule, index) => {
        const select = element('select', { className: 'wst-select' });
        if (!workspaces.some((workspace) => workspace.id === rule.workspaceId)) {
          select.append(element('option', { value: '', textContent: 'Workspace…', selected: true }));
        }
        for (const workspace of workspaces) {
          select.append(element('option', { value: String(workspace.id), textContent: workspace.name, selected: workspace.id === rule.workspaceId }));
        }
        select.onchange = () => { rule.workspaceId = workspaces.find((workspace) => String(workspace.id) === select.value)?.id; };

        const input = element('input', { className: 'wst-expression', value: rule.expression, placeholder: 'site:youtube.com OR site:youtu.be', spellcheck: false });
        const status = element('span', { className: 'wst-status' });
        const errorLine = element('div', { className: 'wst-error' });
        const updateStatus = () => {
          rule.expression = input.value;
          errorLine.textContent = '';
          input.classList.remove('wst-invalid');
          try {
            const tree = parseRuleExpression(input.value);
            const matching = tree ? pages.filter((entry) => evaluate(tree, entry.page)) : [];
            status.textContent = tree ? `${matching.length} tab${matching.length === 1 ? '' : 's'}` : '';
            status.title = matching.slice(0, 25).map((entry) => entry.tab.title || entry.tab.url).join('\n');
          } catch (error) {
            status.textContent = 'error';
            status.title = '';
            errorLine.textContent = `${error.message} (character ${error.position + 1})`;
            input.classList.add('wst-invalid');
          }
        };
        input.oninput = updateStatus;
        updateStatus();

        const swap = (otherIndex) => {
          [draft[index], draft[otherIndex]] = [draft[otherIndex], draft[index]];
          renderRows();
        };
        const upButton = button('↑', () => swap(index - 1), 'wst-icon');
        const downButton = button('↓', () => swap(index + 1), 'wst-icon');
        const deleteButton = button('✕', () => { draft.splice(index, 1); renderRows(); }, 'wst-icon');
        upButton.disabled = index === 0;
        downButton.disabled = index === draft.length - 1;
        upButton.title = 'Move up (earlier rules win)';
        deleteButton.title = 'Delete rule';

        list.append(element('div', { className: 'wst-rule' }, [
          element('div', { className: 'wst-rule-row' }, [select, input, status, upButton, downButton, deleteButton]),
          errorLine,
        ]));
      });
      if (!draft.length) list.append(element('div', { className: 'wst-empty', textContent: 'No rules yet.' }));
    };

    const save = () => {
      const problems = [];
      draft.forEach((rule, index) => {
        if (!rule.expression.trim()) return;
        if (!workspaces.some((workspace) => workspace.id === rule.workspaceId)) problems.push(`rule ${index + 1}: pick a workspace`);
        try { parseRuleExpression(rule.expression); } catch (error) { problems.push(`rule ${index + 1}: ${error.message}`); }
      });
      if (problems.length) {
        message.textContent = problems.join('; ');
        return;
      }
      saveRules(draft.filter((rule) => rule.expression.trim()));
      renderMain(popup);
    };

    renderRows();
    popup.replaceChildren(
      element('div', { className: 'wst-title', textContent: 'Sort rules' }),
      element('details', { className: 'wst-help' }, [
        element('summary', { textContent: 'Syntax' }),
        element('pre', { textContent: SYNTAX_HELP }),
      ]),
      list,
      message,
      element('div', { className: 'wst-actions' }, [
        button('+ Add rule', () => { draft.push({ workspaceId: undefined, expression: '' }); renderRows(); list.lastElementChild?.querySelector('input')?.focus(); }, 'wst-left'),
        button('Cancel', () => renderMain(popup)),
        button('Save', save, 'wst-primary'),
      ]),
    );
  }

  // ---- Popup + toolbar button --------------------------------------------
  function togglePopup(anchor) {
    const existing = document.getElementById(POPUP_ID);
    if (existing) { existing.remove(); return; }
    const popup = element('div', { id: POPUP_ID });
    const rect = anchor.getBoundingClientRect();
    popup.style.right = `${Math.max(4, window.innerWidth - rect.right)}px`;
    if (rect.top > window.innerHeight / 2) {
      popup.style.bottom = `${window.innerHeight - rect.top + 4}px`;
      popup.style.maxHeight = `${rect.top - 12}px`;
    } else {
      popup.style.top = `${rect.bottom + 4}px`;
      popup.style.maxHeight = `${window.innerHeight - rect.bottom - 12}px`;
    }
    document.body.append(popup);
    renderMain(popup);
  }

  document.addEventListener('mousedown', (event) => {
    const popup = document.getElementById(POPUP_ID);
    if (popup && !popup.contains(event.target) && !event.target.closest?.(`#${BUTTON_ID}`)) popup.remove();
  }, true);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') document.getElementById(POPUP_ID)?.remove();
  });

  // Vivaldi's React UI re-renders toolbars, so re-attach whenever the button disappears.
  // Until the address bar toolbar exists the button floats bottom-right.
  function mountButton() {
    const toolbar = document.querySelector('.toolbar-mainbar');
    let toolbarButton = document.getElementById(BUTTON_ID);
    if (toolbarButton && (toolbarButton.classList.contains('wst-in-toolbar') || !toolbar)) return;
    if (!toolbarButton) {
      toolbarButton = element('button', { id: BUTTON_ID, title: 'Workspace tools' });
      // Static markup only; nothing user- or page-supplied goes through innerHTML.
      toolbarButton.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><rect x="1" y="1" width="6" height="6" rx="1"/><rect x="9" y="1" width="6" height="6" rx="1"/><rect x="1" y="9" width="6" height="6" rx="1"/><rect x="9" y="9" width="6" height="6" rx="1" opacity=".5"/></svg>';
      toolbarButton.addEventListener('click', (event) => { event.stopPropagation(); togglePopup(toolbarButton); });
    }
    toolbarButton.className = toolbar ? 'wst-in-toolbar' : 'wst-floating';
    (toolbar ?? document.body).append(toolbarButton);
  }

  const style = element('style', { textContent: `
    #${BUTTON_ID} { display: flex; align-items: center; justify-content: center; border: 0; background: transparent;
      color: var(--colorFg, inherit); border-radius: var(--radius, 4px); cursor: pointer; }
    #${BUTTON_ID}.wst-in-toolbar { width: 34px; height: 28px; align-self: center; }
    #${BUTTON_ID}:hover { background: var(--colorBgDark, rgba(127,127,127,.2)); }
    #${BUTTON_ID}.wst-floating { position: fixed; right: 12px; bottom: 12px; width: 32px; height: 32px; z-index: 99999;
      background: var(--colorBg, #333); box-shadow: 0 2px 8px rgba(0,0,0,.4); }
    #${POPUP_ID} { position: fixed; z-index: 100000; width: 380px; overflow-y: auto; padding: 8px; box-sizing: border-box;
      background: var(--colorBg, #2b2b2b); color: var(--colorFg, #eee); border: 1px solid var(--colorBorder, #555);
      border-radius: var(--radius, 6px); box-shadow: 0 6px 24px rgba(0,0,0,.45); font: 13px system-ui, sans-serif; }
    #${POPUP_ID}.wst-wide-popup { width: min(760px, calc(100vw - 16px)); }
    #${POPUP_ID} .wst-title { font-weight: 600; margin: 2px 4px 8px; }
    #${POPUP_ID} .wst-separator { height: 1px; background: var(--colorBorder, #555); margin: 8px 0; }
    #${POPUP_ID} .wst-split { display: flex; gap: 4px; margin-bottom: 4px; }
    #${POPUP_ID} .wst-grow { flex: 1; }
    #${POPUP_ID} .wst-row { display: grid; grid-template-columns: 1fr auto auto auto; gap: 6px; align-items: center; padding: 3px 4px; }
    #${POPUP_ID} .wst-count, #${POPUP_ID} .wst-status { opacity: .7; font-variant-numeric: tabular-nums; }
    #${POPUP_ID} .wst-action, #${POPUP_ID} select, #${POPUP_ID} input { padding: 3px 8px; border-radius: var(--radius, 4px);
      border: 1px solid var(--colorBorder, #555); background: var(--colorBgLight, transparent); color: inherit; font: inherit; }
    #${POPUP_ID} .wst-action { cursor: pointer; }
    #${POPUP_ID} .wst-action:disabled { opacity: .4; cursor: default; }
    #${POPUP_ID} .wst-wide { width: 100%; }
    #${POPUP_ID} .wst-icon { padding: 3px 6px; min-width: 26px; }
    #${POPUP_ID} .wst-primary { background: var(--colorHighlightBg, #3a6ea5); color: var(--colorHighlightFg, #fff); border-color: transparent; }
    #${POPUP_ID} .wst-list { max-height: 50vh; overflow-y: auto; margin-bottom: 8px; }
    #${POPUP_ID} .wst-line { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 2px 4px; }
    #${POPUP_ID} .wst-actions { display: flex; justify-content: flex-end; gap: 6px; }
    #${POPUP_ID} .wst-left { margin-right: auto; }
    #${POPUP_ID} .wst-help { margin: 0 4px 8px; }
    #${POPUP_ID} .wst-help summary { cursor: pointer; opacity: .8; }
    #${POPUP_ID} .wst-help pre { margin: 6px 0 0; padding: 8px; font: 12px ui-monospace, Consolas, monospace; white-space: pre-wrap;
      background: var(--colorBgDark, rgba(0,0,0,.2)); border-radius: var(--radius, 4px); }
    #${POPUP_ID} .wst-rules { max-height: 50vh; overflow-y: auto; margin-bottom: 8px; }
    #${POPUP_ID} .wst-rule { padding: 3px 4px; }
    #${POPUP_ID} .wst-rule-row { display: grid; grid-template-columns: 130px 1fr 56px auto auto auto; gap: 4px; align-items: center; }
    #${POPUP_ID} .wst-expression { font-family: ui-monospace, Consolas, monospace; min-width: 0; }
    #${POPUP_ID} .wst-invalid { border-color: #d9534f; }
    #${POPUP_ID} .wst-error { color: #e8726f; font-size: 12px; margin: 2px 0 0 134px; }
    #${POPUP_ID} .wst-error:empty { display: none; }
    #${POPUP_ID} .wst-message { color: #e8726f; margin: 0 4px 8px; }
    #${POPUP_ID} .wst-message:empty { display: none; }
    #${POPUP_ID} .wst-empty { opacity: .6; padding: 6px 4px; }
  ` });
  document.head.append(style);

  mountButton();
  new MutationObserver(mountButton).observe(document.body, { childList: true, subtree: true });
})();
