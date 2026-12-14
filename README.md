# Vivaldi Workspace Tools

A Vivaldi UI mod that adds a toolbar button for managing workspaces:

- **Quick rule for the current site**: "figma.com goes to Work", one click.
- **Rules**: guided editor ("When *Site is* youtube.com move to *Media*"), with suggestions
  for open sites no rule covers, a live count of matching tabs, and an advanced query mode
  (`site:`, `intitle:`, `OR`, `-exclude`, ...). Changes save as you type.
- **Sort tabs into workspaces**: moves open tabs that match a rule, after a preview.
- **Close duplicate tabs**: same address in the same workspace, after a preview.
- **Sleep / Wake** per workspace.

Rules only move tabs when you press *Sort tabs*; nothing happens in the background.

## Install

Run `install.ps1` (Windows, per-user Vivaldi) and restart Vivaldi. Rerun it after every
Vivaldi update. `install.ps1 -Uninstall` removes it.

## Preview without Vivaldi

Open `preview/preview.html` in any browser. It runs the real `workspace-tools.js` against a
mock browser window with sample tabs (`?theme=light` for the light theme).
