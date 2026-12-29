#!/usr/bin/env fish
# check-vcv.fish — verify harness for the rack-plugins/ plugin and its shared cores.
#
# Runs the structural checks that are easy to get wrong when porting firmwares to
# VCV Rack modules (see rack-plugins/PORTING.md):
#   1. the plugin builds
#   2. every res/*.svg is well-formed XML
#   3. no shared core (*Core.h) leaks a platform include (Arduino/rack/pico/Mod*Common)
#   4. each *Core.h used by a module is included by BOTH a firmware .ino and a VCV .cpp
#      (a core whose only VCV users are excluded modules is reported as "skip", not "FAIL")
#   5. every plugin.json module slug has a matching res/<Slug>.svg and a model registration
#   6. every web/modules/<name>.{json,cpp} mirrors a rack-plugins/src/<name>.cpp
#      that is a MOD1 or MOD2 module in the build
#   7. report only: the MOD1 and MOD2 Rack modules in the build with no web module yet
#   8. the shared-core timers stay correct after ten minutes (scripts/_check_timers.cpp,
#      built with the host c++), and the first edges of the Trigger Burst clock and the
#      Logic Pair flip-flop (scripts/_check_first_edges_burst.cpp, _check_first_edges_logic.cpp)
#      and the sync and gate of the VCO core (scripts/_check_vco_sync.cpp)
#
# Usage: scripts/check-vcv.fish
# Exit status is non-zero if any check fails.
#
# License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

set -l repo_root (cd (dirname (status -f)); pwd)/..
set -l vcv "$repo_root/rack-plugins"
set -l core_dir "$repo_root/firmwares/shared/SynthCore/src"
set -l fw_dir "$repo_root/firmwares"
set -lx PYTHONDONTWRITEBYTECODE 1  # keep python3 from leaving scripts/__pycache__/ behind
set -l fails 0
set -l skips 0

function _ok;   set_color green; echo "ok   $argv"; set_color normal; end
function _bad;  set_color red;   echo "FAIL $argv"; set_color normal; end
function _skip; set_color yellow; echo "skip $argv"; set_color normal; end

echo "== 1. build plugin =="
if make -C "$vcv" >/tmp/check-vcv-build.log 2>&1
    _ok "rack-plugins plugin builds"
else
    _bad "rack-plugins plugin build — see /tmp/check-vcv-build.log"
    tail -15 /tmp/check-vcv-build.log
    set fails (math $fails + 1)
end

echo "== 2. SVG well-formed =="
for svg in "$vcv"/res/*.svg
    if xmllint --noout "$svg" 2>/dev/null
        _ok (basename "$svg")
    else
        _bad (basename "$svg")" — malformed XML (would crash module load)"
        set fails (math $fails + 1)
    end
end

echo "== 3. core purity (no platform includes) =="
for hdr in "$core_dir"/*Core.h "$core_dir"/sc_*.h
    test -f "$hdr"; or continue
    if grep -nE '#include *[<"](Arduino|rack|hardware/|Mod1Common|Mod2Common)' "$hdr" >/dev/null 2>&1
        _bad (basename "$hdr")" leaks a platform include:"
        grep -nE '#include *[<"](Arduino|rack|hardware/|Mod1Common|Mod2Common)' "$hdr"
        set fails (math $fails + 1)
    else
        _ok (basename "$hdr")" pure"
    end
end

echo "== 4. each *Core.h shared by firmware AND vcv =="
# The Rack modules that rack-plugins/Makefile excludes from the build (WIP_SOURCES),
# as bare file names. A core that only excluded modules use cannot be held to the
# shared-by-both rule yet: the license-gated mod2-sample / mod2-breakbeats pair use
# SamplePlayerCore in Rack, but their firmwares still carry their own playback code.
# Report such a core as "skip" so the duplication stays visible without failing the
# harness. Reading the list from the Makefile means a module is checked again as soon
# as it leaves WIP_SOURCES.
# The awk program uses no double backslash on purpose: fish rewrites "\\" to "\" inside
# single quotes. The list starts on the WIP_SOURCES line and ends at the first later
# line that names no src/ file.
set -l excluded (awk '
    /^WIP_SOURCES[ \t]*:=/ { f = 1; first = 1 }
    f {
        if (match($0, /src\/[^ \t]+[.]cpp/)) print substr($0, RSTART + 4, RLENGTH - 4)
        else if (!first) f = 0
        first = 0
    }' "$vcv/Makefile")
for hdr in "$core_dir"/*Core.h
    set -l base (basename "$hdr" .h)            # e.g. ClavesCore / LorenzCore / EgCore
    # cores are included by name without extension; match in firmware .ino and vcv .cpp.
    # Firmwares nest by platform (firmwares/hagiwo-mod1/mod1-*/) and some stay flat
    # (firmwares/rabid-audio-clk/), so search .ino recursively rather than at a fixed depth.
    set -l in_fw  (grep -rlE --include='*.ino' "include[ ]*[<\"]$base" "$fw_dir" 2>/dev/null | wc -l | string trim)
    set -l vcv_users (grep -rlE "include[ ]*[<\"]$base" "$vcv"/src/*.cpp 2>/dev/null)
    set -l in_vcv (count $vcv_users)
    # How many of those Rack users are in the build (not excluded)?
    set -l built 0
    for u in $vcv_users
        contains -- (basename "$u") $excluded; or set built (math $built + 1)
    end
    if test "$in_fw" -ge 1 -a "$in_vcv" -ge 1
        _ok "$base shared (fw=$in_fw vcv=$in_vcv)"
    else if test "$in_vcv" -ge 1 -a "$built" -eq 0
        _skip "$base used only by excluded Rack modules (fw=$in_fw vcv=$in_vcv) — not held to the shared rule"
        set skips (math $skips + 1)
    else
        _bad "$base NOT shared both ways (fw=$in_fw vcv=$in_vcv) — duplication or orphan"
        set fails (math $fails + 1)
    end
end

echo "== 5. plugin.json slugs have SVG + registration =="
python3 "$repo_root/scripts/_check_vcv_reg.py" "$vcv"; or set fails (math $fails + 1)

echo "== 6. each web module mirrors a MOD1 or MOD2 Rack module in the build =="
python3 "$repo_root/scripts/_check_web_modules.py" "$repo_root" mirror; or set fails (math $fails + 1)

echo "== 7. MOD1 and MOD2 Rack modules with no web module (report only) =="
# A module is in the build when no exclusion place marks it excluded: the
# WIP_SOURCES list that check 4 reads, plugin.json, plugin.hpp and plugin.cpp.
# This section never changes the exit status.
python3 "$repo_root/scripts/_check_web_modules.py" "$repo_root" report

echo "== 8. core timers after ten minutes, first edges, and the VCO sync and gate =="
# A float timer that adds dt each sample stops after some minutes (issue #51).
# The check program includes the pure cores directly, so it needs only the host c++.
set -l timer_dir (mktemp -d)
for check in _check_timers _check_first_edges_burst _check_first_edges_logic _check_vco_sync
    if c++ -std=c++11 -O2 -Wall -I "$core_dir" "$repo_root/scripts/$check.cpp" -o "$timer_dir/$check"
        "$timer_dir/$check"; or set fails (math $fails + 1)
    else
        _bad "scripts/$check.cpp does not compile"
        set fails (math $fails + 1)
    end
end
rm -rf "$timer_dir"

echo ""
if test $fails -eq 0
    set_color green; echo "ALL VCV CHECKS PASS"; set_color normal
    test $skips -gt 0; and begin; set_color yellow; echo "($skips core(s) skipped — see the skip lines above)"; set_color normal; end
    exit 0
else
    set_color red; echo "$fails CHECK GROUP(S) FAILED"; set_color normal
    exit 1
end
