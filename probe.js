// Read-only probe for the Vivaldi workspace tools mod.
// Paste into the DevTools console of Vivaldi's UI:
//   vivaldi://inspect/#apps  ->  "inspect" under window.html
// It changes nothing: it only reads prefs and tabs and prints a report.

(async () => {
  // vivaldi.prefs.get has been both callback- and promise-style across versions.
  const getPref = (path) => new Promise((resolve) => {
    try {
      const maybePromise = vivaldi.prefs.get(path, resolve);
      if (maybePromise && typeof maybePromise.then === 'function') maybePromise.then(resolve, () => resolve(undefined));
    } catch (error) {
      console.warn('prefs.get failed for', path, error);
      resolve(undefined);
    }
  });

  const parseExtData = (tab) => {
    try { return tab.vivExtData ? JSON.parse(tab.vivExtData) : {}; } catch { return {}; }
  };

  console.group('API availability');
  console.log('vivaldi.prefs.get         :', typeof vivaldi?.prefs?.get);
  console.log('vivaldi.tabsPrivate.move  :', typeof vivaldi?.tabsPrivate?.move);
  console.log('chrome.tabs.discard       :', typeof chrome?.tabs?.discard);
  console.log('chrome.tabs.reload        :', typeof chrome?.tabs?.reload);
  console.groupEnd();

  // The raw pref shape varies: a bare array, a { value } wrapper, or a JSON string.
  const toArray = (raw) => {
    let value = raw;
    if (value && typeof value === 'object' && !Array.isArray(value) && 'value' in value) value = value.value;
    if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* leave as-is */ } }
    return Array.isArray(value) ? value : [];
  };

  const rawWorkspaces = await getPref('vivaldi.workspaces.list');
  const rawRules = await getPref('vivaldi.workspaces.link_routes');
  console.group('Raw pref values (shape check)');
  console.log('workspaces.list  type:', Array.isArray(rawWorkspaces) ? 'array' : typeof rawWorkspaces, rawWorkspaces);
  console.log('link_routes      type:', Array.isArray(rawRules) ? 'array' : typeof rawRules, rawRules);
  console.groupEnd();

  const workspaces = toArray(rawWorkspaces);
  const rules = toArray(rawRules);
  const workspaceName = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));

  console.group('Workspaces (raw)');
  console.log(workspaces);
  console.groupEnd();

  console.group('Workspace rules / link_routes (raw) - note the "type" values');
  console.log(rules);
  console.table(rules.map((rule) => ({ type: rule.type, expression: rule.expression, workspace: workspaceName.get(rule.workspaceId) ?? rule.workspaceId })));
  console.groupEnd();

  const tabs = await chrome.tabs.query({});
  const report = tabs.map((tab) => {
    const extData = parseExtData(tab);
    return {
      id: tab.id,
      window: tab.windowId,
      workspace: workspaceName.get(extData.workspaceId) ?? (extData.workspaceId === undefined ? '(none)' : extData.workspaceId),
      discarded: tab.discarded,
      active: tab.active,
      pinned: tab.pinned,
      isPanel: extData.panelId !== undefined, // web panels are tabs too; the mod must skip them
      url: (tab.url || tab.pendingUrl || '').slice(0, 80),
    };
  });

  console.group(`Tabs (${tabs.length})`);
  console.table(report);
  console.groupEnd();

  // Shows whether 8.3 also exposes workspaceId as a top-level tab property.
  console.group('Sample tab shape');
  console.log('keys:', tabs[0] && Object.keys(tabs[0]));
  console.log('vivExtData keys:', tabs[0] && Object.keys(parseExtData(tabs[0])));
  console.groupEnd();

  const summary = {};
  for (const row of report.filter((row) => !row.isPanel)) {
    summary[row.workspace] ??= { total: 0, asleep: 0 };
    summary[row.workspace].total++;
    if (row.discarded) summary[row.workspace].asleep++;
  }
  console.group('Per-workspace summary');
  console.table(summary);
  console.groupEnd();
})();
