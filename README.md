# Vivaldi Workspace Tools

A Vivaldi UI mod that adds a toolbar button for managing workspaces:

- **Quick rule for the current site**: "figma.com goes to Work", one click.
- **Rules**: guided editor ("When *Site is* youtube.com move to *Media*"), with suggestions
  for open sites no rule covers, a live count of matching tabs, and an advanced query mode
  (`site:`, `intitle:`, `OR`, `-exclude`, ...). Changes save as you type.
- **Sort tabs into workspaces**: moves open tabs that match a rule, after a preview.
- **Close duplicate tabs**: same address in the same workspace, after a preview.
- **Switch workspaces**, including *No workspace* (this window's tabs that belong to none).
- **Edit workspaces**: create, rename, change icon or emoji, reorder, delete (delete asks in
  Vivaldi's own dialog). This replaces Vivaldi's workspace menu, so its button stays hidden.
- **Sleep / Wake** per workspace.

Rules only move tabs when you press *Sort tabs*; nothing happens in the background.

## Install

**Windows** (per-user Vivaldi): run `install.ps1` and restart Vivaldi. Rerun it after every
Vivaldi update. `install.ps1 -Uninstall` removes it.

**Linux** (system Vivaldi in `/opt/vivaldi`; pass another directory as the last argument):

- `sudo ./install.sh --auto`: installs the mod and a pacman hook
  (`/etc/pacman.d/hooks/vivaldi-workspace-tools.hook`) that reinstalls it after every
  Vivaldi upgrade. The hook runs a root-owned copy in `/usr/local/share/vivaldi-workspace-tools`,
  so rerun `--auto` after pulling changes to this repo.
- `sudo ./install.sh`: installs once, without the hook; rerun after Vivaldi updates.
- `sudo ./install.sh --uninstall`: removes the mod and the hook.

Restart Vivaldi afterwards.

## Preview without Vivaldi

Open `preview/preview.html` in any browser. It runs the real `workspace-tools.js` against a
mock browser window with sample tabs (`?theme=light` for the light theme, `?internals=0` to
see the fallback used when Vivaldi's workspace actions can't be found).

## How it reaches Vivaldi's workspaces

Vivaldi's workspace store only writes `vivaldi.workspaces.list` and never reads it back, so
the mod calls Vivaldi's own actions (`addWorkspace`, `setName`, `setOrder`,
`setActiveWorkspace`, ...). It finds them in Vivaldi's webpack registry by a marker in each
module's source, not by module id, so it survives most Vivaldi updates. If a future version
breaks that, the console shows a `[workspace-tools]` warning: switching then goes through
Vivaldi's hidden workspace button, and editing is turned off.
