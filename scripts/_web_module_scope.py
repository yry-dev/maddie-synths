#!/usr/bin/env python3
"""Which Rack modules may have a web module. Shared by
scripts/_new_web_module.py and scripts/_check_web_modules.py, so the scaffold
and the check-vcv report use one rule.

A Rack module may have a web module when:
  - its name starts with one of SCOPE_PREFIXES (MOD1 and MOD2 only),
  - it is not in MI_MODULES, and
  - it is in the Rack build: none of the exclusion places marks it excluded.
"""
# License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

import json
import os
import re

# Web modules cover the MOD1 and MOD2 platforms only.
SCOPE_PREFIXES = ("mod1-", "mod2-")

# These need the Mutable Instruments libraries, which the web module build
# does not have. Whether they get a web module is decided later.
MI_MODULES = ("mod2-braids", "mod2-tides")


def scope_problem(name):
    """Why `name` may not have a web module, or None. Ignores the Rack build."""
    if not name.startswith(SCOPE_PREFIXES):
        return f"web modules cover only {' and '.join(p + '*' for p in SCOPE_PREFIXES)} modules"
    if name in MI_MODULES:
        return "decide later; it needs the Mutable Instruments libraries"
    return None


def wip_sources(root):
    """File names in WIP_SOURCES in rack-plugins/Makefile (the same rule as check-vcv.fish)."""
    names, on, first = [], False, False
    for line in open(os.path.join(root, "rack-plugins", "Makefile"), encoding="utf-8"):
        if re.match(r"^WIP_SOURCES[ \t]*:=", line):
            on, first = True, True
        if on:
            m = re.search(r"src/([^ \t]+\.cpp)", line)
            if m:
                names.append(m.group(1))
            elif not first:
                on = False
            first = False
    return names


def model_var(root, name):
    """The Model* variable that rack-plugins/src/<name>.cpp registers, or None."""
    path = os.path.join(root, "rack-plugins", "src", name + ".cpp")
    if not os.path.exists(path):
        return None
    m = re.search(r"(\w+)\s*=\s*createModel<[^>]+>\(", open(path, encoding="utf-8").read())
    return m.group(1) if m else None


def exclusion_reasons(root, name):
    """Each place that marks the Rack module `name` as excluded from the build."""
    pj = json.load(open(os.path.join(root, "plugin.json"), encoding="utf-8"))
    src = os.path.join(root, "rack-plugins", "src")
    hpp = open(os.path.join(src, "plugin.hpp"), encoding="utf-8").read()
    cpp = open(os.path.join(src, "plugin.cpp"), encoding="utf-8").read()
    var = model_var(root, name)
    reasons = []
    if name + ".cpp" in wip_sources(root):
        reasons.append("rack-plugins/Makefile lists it in WIP_SOURCES")
    if any(m.get("slug") == name for m in pj.get("wipModules", [])):
        reasons.append('plugin.json lists it in "wipModules"')
    if not any(m.get("slug") == name for m in pj.get("modules", [])):
        reasons.append('plugin.json does not list it in "modules"')
    if var is None:
        reasons.append(f"rack-plugins/src/{name}.cpp registers no model")
    else:
        if not re.search(r"^\s*extern\s+Model\*\s+" + var + r"\s*;", hpp, re.M):
            reasons.append(f"plugin.hpp has no active `extern Model* {var};`")
        if not re.search(r"^\s*\w+->addModel\(\s*" + var + r"\s*\)\s*;", cpp, re.M):
            reasons.append(f"plugin.cpp has no active `addModel({var})`")
    return reasons
