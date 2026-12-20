#!/usr/bin/env bash
# Linux counterpart of install.ps1: copies workspace-tools.js next to Vivaldi's window.html
# and adds a script tag for it.
#
#   sudo ./install.sh              install once (package updates undo it)
#   sudo ./install.sh --auto       install, plus a pacman hook that reinstalls after every
#                                  Vivaldi upgrade; rerun after pulling repo changes
#   sudo ./install.sh --uninstall  remove the mod and the hook
#
# Optional last argument: Vivaldi directory (default /opt/vivaldi).
set -euo pipefail

mode=install
case ${1:-} in
  --auto) mode=auto; shift ;;
  --uninstall|-u) mode=uninstall; shift ;;
esac
vivaldi_dir=${1:-/opt/vivaldi}

mod=workspace-tools.js
tag='<script src="workspace-tools.js"></script>'
res="$vivaldi_dir/resources/vivaldi"
html="$res/window.html"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
share=/usr/local/share/vivaldi-workspace-tools
hook=/etc/pacman.d/hooks/vivaldi-workspace-tools.hook

[[ -f $html ]] || { echo "window.html not found at $html" >&2; exit 1; }
[[ -w $html ]] || { echo "No write access to $html; run with sudo." >&2; exit 1; }

if [[ $mode == uninstall ]]; then
  sed -i "\|^ *$tag\$|d" "$html"
  rm -f "$res/$mod" "$html.original"
  if [[ -e $hook || -d $share ]]; then
    rm -f "$hook"
    rm -rf "$share"
    echo "Removed the pacman hook."
  fi
  echo "Removed from $vivaldi_dir. Restart Vivaldi."
  exit 0
fi

if [[ $mode == auto ]]; then
  # The hook runs as root, so it runs a root-owned copy, never the user-writable checkout.
  install -d -m 755 "$share" /etc/pacman.d/hooks
  install -m 755 "$here/install.sh" "$share/install.sh"
  install -m 644 "$here/$mod" "$share/$mod"
  cat > "$hook" <<EOF
[Trigger]
Operation = Install
Operation = Upgrade
Type = Package
Target = vivaldi

[Action]
Description = Reinstalling Vivaldi Workspace Tools mod...
When = PostTransaction
Exec = $share/install.sh $vivaldi_dir
EOF
  chmod 644 "$hook"
  echo "Pacman hook installed: $hook"
fi

install -m 644 "$here/$mod" "$res/$mod"

if ! grep -qF "$tag" "$html"; then
  cp -p "$html" "$html.original"
  grep -q '</body>' "$html" || { echo 'No </body> in window.html; Vivaldi changed its layout.' >&2; exit 1; }
  tmp=$(mktemp "$html.XXXXXX")
  awk -v tag="  $tag" '{ lines[NR] = $0; if ($0 ~ /<\/body>/) last = NR }
    END { for (i = 1; i <= NR; i++) { if (i == last) print tag; print lines[i] } }' "$html" > "$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$html"
fi

echo "Installed into $vivaldi_dir. Restart Vivaldi to load it."
