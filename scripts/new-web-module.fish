#!/usr/bin/env fish
# new-web-module.fish — scaffold a web module from its Rack module (see the web
# module section of rack-plugins/PORTING.md). Reads rack-plugins/src/<name>.cpp
# and creates web/modules/<name>.cpp (the glue) and web/modules/<name>.json (the
# description): enums, controls, settings, jacks, lights and panel positions.
#
# Usage:
#   scripts/new-web-module.fish [--dry-run] <name>
# Example:
#   scripts/new-web-module.fish mod1-lfo
#
# --dry-run prints both files and writes nothing.
#
# The output is NOT finished. The glue starts with an #error line, so
# `make web-wasm` fails until you copy the Rack module's process() into it and
# delete that line. `pnpm test` fails while either file holds a "FILL IN"
# marker. The JSON marks the description, each input and output kind, each
# output range, each light name, and the credit text and link. It fills in the
# credit license from the firmware's LICENSE.md, because a web module's credit
# names its firmware's license. The glue marks its header comment,
# wm_process(), and one "FILL IN: check ..." line for each thing the parser was
# not sure of or left out. The script prints the steps that finish the module.
#
# Only MOD1 and MOD2 modules in the Rack build get a web module
# (scripts/_web_module_scope.py). The script refuses any other module, refuses
# mod2-braids and mod2-tides for now, and never overwrites a file.
#
# License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

set -l repo_root (cd (dirname (status -f)); pwd)/..
set -l usage "usage: new-web-module.fish [--dry-run] <name>   (for example: new-web-module.fish mod1-lfo)"

set -l flags
set -l names
for a in $argv
    switch $a
        case --dry-run
            set -a flags $a
        case '-*'
            echo "ERROR: unknown option $a" >&2
            echo $usage >&2
            exit 2
        case '*'
            set -a names $a
    end
end

if test (count $names) -ne 1
    echo $usage >&2
    exit 2
end

python3 "$repo_root/scripts/_new_web_module.py" "$repo_root" $names[1] $flags
