#!/usr/bin/env python3
"""Check that each web module mirrors a Rack module, and report the Rack
modules that have no web module. Helper for scripts/check-vcv.fish.

Usage: _check_web_modules.py <repo_root> mirror
       _check_web_modules.py <repo_root> report

mirror: every web/modules/<name>.json and .cpp needs a rack-plugins/src/<name>.cpp
        that may have a web module: a MOD1 or MOD2 module in the Rack build (the
        rule in scripts/_web_module_scope.py). Exit non-zero on any web module
        that breaks the rule.
report: list each MOD1 and MOD2 module in the Rack build with no
        web/modules/<name>.json. "In the Rack build" means that no exclusion
        place (WIP_SOURCES, plugin.json, plugin.hpp, plugin.cpp) marks it
        excluded. Always exit 0, even on an error.
"""
# License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

import json
import os
import sys

from _web_module_scope import MI_MODULES, SCOPE_PREFIXES, exclusion_reasons, scope_problem


def mirror(root):
    web = os.path.join(root, "web", "modules")
    files = os.listdir(web) if os.path.isdir(web) else []
    names = sorted({os.path.splitext(f)[0] for f in files if f.endswith((".json", ".cpp"))})
    bad = 0
    for n in names:
        if not os.path.exists(os.path.join(root, "rack-plugins", "src", n + ".cpp")):
            problem = f"no rack-plugins/src/{n}.cpp; a web module must mirror a Rack module"
        else:
            reasons = exclusion_reasons(root, n)
            problem = scope_problem(n) or (
                "its Rack module is excluded from the build: " + "; ".join(reasons) if reasons else None
            )
        if problem:
            print(f"  FAIL web/modules/{n}: {problem}")
            bad += 1
    if bad:
        return 1
    print(f"  ok   {len(names)} web modules: each mirrors a MOD1 or MOD2 Rack module in the build")
    return 0


def report(root):
    pj = json.load(open(os.path.join(root, "plugin.json"), encoding="utf-8"))
    slugs = [m["slug"] for m in pj["modules"] if m["slug"].startswith(SCOPE_PREFIXES)]
    built = [s for s in slugs if not exclusion_reasons(root, s)]
    missing = sorted(s for s in built if not os.path.exists(os.path.join(root, "web", "modules", s + ".json")))
    print(
        f"  {len(built) - len(missing)} of {len(built)} MOD1 and MOD2 Rack modules in the build "
        "have a web module. These have none:"
    )
    for s in missing:
        print(f"    {s}")
    waiting = [s for s in MI_MODULES if s in missing]
    if waiting:
        print(f"  ({' and '.join(waiting)} need the Mutable Instruments libraries; they stay on this list for now.)")


def main():
    if len(sys.argv) != 3 or sys.argv[2] not in ("mirror", "report"):
        print(__doc__.split("\n\n")[1], file=sys.stderr)
        return 2
    root = sys.argv[1]
    if sys.argv[2] == "mirror":
        return mirror(root)
    # A report must never change check-vcv's exit status.
    try:
        report(root)
    except Exception as err:  # noqa: BLE001
        print(f"  warning: the report could not run: {err}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
