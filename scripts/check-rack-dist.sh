#!/bin/sh
# check-rack-dist.sh — check that a built VCV Rack package carries its licences.
#
# A .vcvplugin is a zstd-compressed tar. This script lists the package and
# fails unless it holds:
#   - maddie-synths/LICENSE.md, the licence of the plugin;
#   - maddie-synths/LICENSES/Apache-2.0.txt, the same bytes as the repo's
#     LICENSES/Apache-2.0.txt;
#   - maddie-synths/LICENSES/UPSTREAM-NOTICES.md, with a line that names
#     each upstream author: Sean Luke (GRAINS), Robert Heel, Julian Knight
#     (rabid.audio), and with --mi also Emilie Gillet (Mutable Instruments).
#     The line must be in a firmware or library notice, not in the notice of
#     the shared cores. The file must also hold one "## <module> (" notice
#     for each module in the package's plugin.json whose firmware LICENSE.md
#     in the repo is MIT or Apache 2.0, and no other module notice;
#   - when plugin.json lists a GPLv3 module (GPL_MODULES below, Tiny Braids):
#     maddie-synths/LICENSES/GPL-3.0.txt, the same bytes as the repo's
#     LICENSES/GPL-3.0.txt; that module's notice, with a line that names the
#     firmware author (blueprint@poetaster.de); and "GPL-3.0-only" as the
#     licence in plugin.json.
# scripts/_rack_notices.py writes the LICENSES/ folder at `make rack-dist`.
#
# Usage: scripts/check-rack-dist.sh [--mi] [package.vcvplugin ...]
#   With no package, check every rack-plugins/dist/*.vcvplugin.
#   --mi  the build compiled the Mutable Instruments libraries (CI always does).
#         It may stand anywhere among the arguments.
# Exit status is non-zero if a check fails. Needs zstd, tar and jq.
#
# License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

set -u

repo_root=$(cd "$(dirname "$0")/.." && pwd)
slug=maddie-synths
# The Rack modules that hold GPLv3 code (rack-plugins/LICENSE.md, "Carve-out:
# Tiny Braids"). This list is kept here by hand, apart from
# scripts/_rack_notices.py, so a fault there still fails here.
GPL_MODULES="mod2-braids"
mi=0
pkgs=""
for arg in "$@"; do
    if [ "$arg" = "--mi" ]; then
        mi=1
    else
        # A newline separates the package paths, so a path may hold a space.
        pkgs="$pkgs$arg
"
    fi
done
if [ -z "$pkgs" ]; then
    for p in "$repo_root"/rack-plugins/dist/*.vcvplugin; do
        pkgs="$pkgs$p
"
    done
fi

fails=0
ok()  { echo "ok   $*"; }
bad() { echo "FAIL $*"; fails=$((fails + 1)); }

old_ifs=$IFS
IFS='
'
set -f
for pkg in $pkgs; do
    IFS=$old_ifs
    echo "== $pkg =="
    if [ ! -f "$pkg" ]; then
        bad "no package at $pkg (run make rack-dist first)"
        continue
    fi
    list=$(zstd -dc "$pkg" | tar -t) || { bad "cannot list $pkg"; continue; }

    for f in LICENSE.md LICENSES/Apache-2.0.txt LICENSES/UPSTREAM-NOTICES.md; do
        if printf '%s\n' "$list" | grep -qx "$slug/$f"; then
            ok "$slug/$f"
        else
            bad "$slug/$f is missing from the package"
        fi
    done

    if zstd -dc "$pkg" | tar -xOf - "$slug/LICENSES/Apache-2.0.txt" 2>/dev/null \
        | cmp -s - "$repo_root/LICENSES/Apache-2.0.txt"; then
        ok "LICENSES/Apache-2.0.txt is the repo's Apache 2.0 text"
    else
        bad "LICENSES/Apache-2.0.txt differs from the repo's LICENSES/Apache-2.0.txt"
    fi

    # Drop the shared-cores section first: its own text names the upstream
    # authors too, so it must not stand in for a missing firmware notice.
    notices=$(zstd -dc "$pkg" | tar -xOf - "$slug/LICENSES/UPSTREAM-NOTICES.md" 2>/dev/null \
        | awk '/^## / { skip = ($0 ~ /^## Shared cores/) } !skip')
    # One grep pattern per author. The MIT notices name each author on a
    # Copyright line; the GRAINS notices break "Sean Luke" from "Copyright"
    # across lines, so that pattern is the name alone.
    authors="Sean Luke|Copyright.*Robert Heel|Copyright.*Julian Knight"
    [ $mi -eq 1 ] && authors="$authors|Copyright.*Emilie Gillet"
    IFS='|'
    for author in $authors; do
        line=$(printf '%s\n' "$notices" | grep -m1 "$author")
        if [ -n "$line" ]; then
            ok "notice /$author/: $(printf '%s' "$line" | sed 's/^ *//')"
        else
            bad "UPSTREAM-NOTICES.md has no line that matches /$author/"
        fi
    done
    IFS=$old_ifs

    # Count the module notices. The expected list comes from the package's own
    # plugin.json and each module's firmware LICENSE.md in the repo: one
    # "## <module> (" heading for each module whose LICENSE.md is MIT or
    # Apache 2.0. This does not reuse scripts/_rack_notices.py, so a fault
    # there that drops a notice still fails here.
    modules=$(zstd -dc "$pkg" | tar -xOf - "$slug/plugin.json" 2>/dev/null | jq -r '.modules[].slug')
    if [ -z "$modules" ]; then
        bad "cannot read the module list from $slug/plugin.json"
    fi
    want=0
    got=0
    gpl=0
    for m in $modules; do
        lic=$(find "$repo_root/firmwares" -path "*/$m/LICENSE.md" | head -n 1)
        title=$(head -n 1 "$lic" 2>/dev/null)
        case "$title" in
            "# MIT License"|"# Apache License 2.0") ;;
            "# GNU General Public License v3.0")
                case " $GPL_MODULES " in
                    *" $m "*) gpl=1 ;;
                    *) continue ;;
                esac ;;
            *) continue ;;
        esac
        want=$((want + 1))
        if printf '%s\n' "$notices" | grep -q "^## $m ("; then
            got=$((got + 1))
        else
            bad "UPSTREAM-NOTICES.md has no notice for $m ($title)"
        fi
    done
    have=$(printf '%s\n' "$notices" | grep -c '^## [a-z0-9-]* (')
    if [ "$got" -eq "$want" ] && [ "$have" -eq "$want" ]; then
        ok "$have module notices, one for each MIT, Apache 2.0 or GPLv3 module in plugin.json"
    elif [ "$have" -ne "$want" ]; then
        bad "UPSTREAM-NOTICES.md has $have module notices; plugin.json needs $want"
    fi

    # A GPLv3 module puts the whole package under GPLv3: it must carry the
    # licence text, name the firmware author, and say so in plugin.json.
    if [ "$gpl" -eq 1 ]; then
        if zstd -dc "$pkg" | tar -xOf - "$slug/LICENSES/GPL-3.0.txt" 2>/dev/null \
            | cmp -s - "$repo_root/LICENSES/GPL-3.0.txt"; then
            ok "LICENSES/GPL-3.0.txt is the repo's GPL 3.0 text"
        else
            bad "LICENSES/GPL-3.0.txt is missing or differs from the repo's LICENSES/GPL-3.0.txt"
        fi
        line=$(printf '%s\n' "$notices" | grep -m1 "Copyright.*blueprint@poetaster.de")
        if [ -n "$line" ]; then
            ok "notice /Copyright.*blueprint@poetaster.de/: $(printf '%s' "$line" | sed 's/^ *//')"
        else
            bad "UPSTREAM-NOTICES.md has no line that matches /Copyright.*blueprint@poetaster.de/"
        fi
        lic_id=$(zstd -dc "$pkg" | tar -xOf - "$slug/plugin.json" 2>/dev/null | jq -r '.license')
        if [ "$lic_id" = "GPL-3.0-only" ]; then
            ok "plugin.json license is GPL-3.0-only"
        else
            bad "plugin.json license is \"$lic_id\"; a package with a GPLv3 module needs GPL-3.0-only"
        fi
    fi
    IFS='
'
done
IFS=$old_ifs
set +f

if [ $fails -eq 0 ]; then
    echo "ALL PACKAGE LICENCE CHECKS PASS"
    exit 0
fi
echo "$fails PACKAGE LICENCE CHECK(S) FAILED"
exit 1
