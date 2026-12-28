#!/usr/bin/env python3
"""Scaffold a web module from its Rack module. Helper for
scripts/new-web-module.fish.

Reads rack-plugins/src/<name>.cpp and writes:

  web/modules/<name>.cpp    glue: the fixed wm_* interface, filled in except
                            for wm_process() and the header comment
  web/modules/<name>.json   description: controls, settings, lights and jacks
                            with the Rack widget's hole centers

The parser reads what the Rack module states plainly: the core includes, the
enums, the config*() calls, the mm2px(Vec(x, y)) widget lines, the panel SVG
and the right-click menu items. It cannot read process(), so it cannot know an
output's kind or volt range, and it cannot know the upstream credit text and
link. A web module's credit names the licence of its firmware, not the MIT
licence of the core rewrite or the glue: the script reads the first heading of
firmwares/<platform>/<name>/LICENSE.md and fills in the licence name and link
from LICENSES, and it puts the first paragraph of that file in the credit hint.
Each value that it cannot fill in becomes a "FILL IN: ..." string in the JSON. Each thing
it is not sure of, or leaves out, becomes a "FILL IN: check ..." line in the
glue header. A latch whose Rack switch names its two states gets those names
as its "choices". The glue starts with an #error line. So `make web-wasm` fails
until the author copies process() and removes that line, and the Vitest check
in web/tests/unit/module-files.test.js fails while any "FILL IN" marker is left.

Only MOD1 and MOD2 modules in the Rack build get a web module; the rule lives
in scripts/_web_module_scope.py.

Usage: _new_web_module.py <repo_root> <name> [--dry-run]
       _new_web_module.py --self-check
  --dry-run     print both files to stdout and write nothing. The check for
                existing target files is skipped, so it also runs for a module
                that already has a web module.
  --self-check  prove that the number parser refuses the C arithmetic that
                Python gets wrong (integer division, %, integer casts).
"""
# License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

import ast
import datetime
import json
import os
import re
import subprocess
import sys
import textwrap

from _web_module_scope import exclusion_reasons, scope_problem

MARK = "FILL IN"
USAGE = "usage: new-web-module.fish [--dry-run] <name>   (for example: new-web-module.fish mod1-lfo)"

# Hole center (mm) -> hardware jack label. MOD1 and MOD2 share one 4 HP panel
# with the same four jack holes; only the labels differ.
JACK_LABELS = {
    "mod1": {(5.31, 99.32): "F1", (14.71, 99.3): "F2", (5.31, 112.28): "F3", (14.71, 112.28): "F4"},
    "mod2": {(5.31, 99.32): "IN1", (14.71, 99.3): "IN2", (5.31, 112.28): "OUT", (14.71, 112.28): "CV"},
}

# Rack light widget -> the color the page draws. Only the colors that a web
# module already uses are here.
LIGHT_COLORS = {"GreenLight": "#4cff4c"}

INPUT_KINDS = "trigger, gate, cv, voct or audio"
OUTPUT_KINDS = "audio, cv or gate"

# First heading of a firmware LICENSE.md -> (licence name, licence link) for
# the web module's credit. Each link is one that the repo already holds.
LICENSES = {
    "# CC0 1.0 Universal (CC0 1.0) Public Domain Dedication": (
        "CC0 1.0 Universal",
        "https://creativecommons.org/publicdomain/zero/1.0/legalcode",
    ),
    "# Apache License 2.0": ("Apache License 2.0", "https://www.apache.org/licenses/LICENSE-2.0"),
    "# MIT License": ("MIT License", "https://opensource.org/license/mit"),
    "# GNU General Public License v3.0": ("GNU General Public License v3.0", "https://www.gnu.org/licenses/gpl-3.0.txt"),
}


def firmware_license(root, name):
    """(repo path, first heading, first paragraph) of the firmware's LICENSE.md,
    firmwares/<platform>/<name>/LICENSE.md, or None if there is none."""
    base = os.path.join(root, "firmwares")
    for plat in sorted(os.listdir(base)):
        path = os.path.join(base, plat, name, "LICENSE.md")
        if os.path.isfile(path):
            lines = [l.strip() for l in open(path, encoding="utf-8").read().splitlines()]
            heading = lines[0] if lines else ""
            para = []
            for l in lines[1:]:
                if l:
                    para.append(l)
                elif para:
                    break
            return os.path.relpath(path, root), heading, " ".join(para)
    return None


class Notes:
    """What the parser could not read or could not be sure of."""

    def __init__(self):
        self.items = []

    def add(self, text):
        if text not in self.items:
            self.items.append(text)


def fail(msg):
    print(f"ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


# ---- C++ text helpers ------------------------------------------------------


def strip_comments(src):
    """Remove // and /* */ comments. Keep string and char literals."""
    out, i, n = [], 0, len(src)
    while i < n:
        c = src[i]
        if c in "\"'":
            j = i + 1
            while j < n and src[j] != c:
                j += 2 if src[j] == "\\" else 1
            out.append(src[i : j + 1])
            i = j + 1
        elif src.startswith("//", i):
            j = src.find("\n", i)
            i = n if j < 0 else j
        elif src.startswith("/*", i):
            j = src.find("*/", i + 2)
            out.append(" ")
            i = n if j < 0 else j + 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def balanced(src, start, open_c="(", close_c=")"):
    """Index just past the bracket that closes the one at src[start]."""
    depth, i, n = 0, start, len(src)
    while i < n:
        c = src[i]
        if c == '"':
            i += 1
            while i < n and src[i] != '"':
                i += 2 if src[i] == "\\" else 1
        elif c == open_c:
            depth += 1
        elif c == close_c:
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return n


def split_args(s):
    """Split a call's argument text at top-level commas."""
    # A '<' right after a name opens a template argument list (std::vector<...>);
    # any other '<' or '>' is a comparison and does not count.
    args, depth, angle, cur, i = [], 0, 0, [], 0
    while i < len(s):
        c = s[i]
        if c == '"':
            j = i + 1
            while j < len(s) and s[j] != '"':
                j += 2 if s[j] == "\\" else 1
            cur.append(s[i : j + 1])
            i = j + 1
            continue
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
        elif c == "<" and i > 0 and re.match(r"\w", s[i - 1]):
            angle += 1
        elif c == ">" and angle > 0 and s[i - 1] != "-":
            angle -= 1
        if c == "," and depth == 0 and angle == 0:
            args.append("".join(cur).strip())
            cur = []
        else:
            cur.append(c)
        i += 1
    if "".join(cur).strip():
        args.append("".join(cur).strip())
    return args


def calls(src, name):
    """Every call of `name(...)` in src, as a list of argument strings."""
    found = []
    for m in re.finditer(r"\b" + name + r"\s*(?:<[\w:]+>)?\s*\(", src):
        start = m.end() - 1
        end = balanced(src, start)
        found.append(split_args(src[start + 1 : end - 1]))
    return found


def c_string(expr):
    """The value of one or more adjacent C string literals, or None."""
    expr = expr.strip()
    parts = re.findall(r'"((?:[^"\\]|\\.)*)"', expr)
    if not parts or re.sub(r'"((?:[^"\\]|\\.)*)"', "", expr).strip():
        return None
    text = "".join(parts)
    return re.sub(r"\\(.)", lambda m: {"n": "\n", "t": "\t"}.get(m.group(1), m.group(1)), text)


def string_list(expr, vectors):
    """A braced list of string literals, or the name of a static vector of them."""
    expr = expr.strip()
    if expr.startswith("{") and expr.endswith("}"):
        items = [c_string(a) for a in split_args(expr[1:-1])]
        return None if any(i is None for i in items) else items
    return vectors.get(expr.split("::")[-1])


def last_ident(expr):
    m = re.search(r"(\w+)\s*$", expr)
    return m.group(1) if m else None


# ---- numbers ---------------------------------------------------------------


def find_constants(texts):
    """NAME -> expression text, from constexpr/const lines, #defines and enums."""
    consts = {}
    for t in texts:
        for m in re.finditer(r"\b(?:constexpr|const)\s+(?:static\s+)?[\w:]+\s+(\w+)\s*=\s*([^;{}]+);", t):
            consts.setdefault(m.group(1), m.group(2))
        for m in re.finditer(r"^\s*#define\s+(\w+)\s+([^\n]+)$", t, re.M):
            consts.setdefault(m.group(1), m.group(2))
        for m in re.finditer(r"\benum\b(?:\s+class)?\s*\w*\s*(?::\s*\w+)?\s*\{([^}]*)\}", t):
            value = -1
            for item in split_args(m.group(1)):
                if "=" in item:
                    key, expr = (x.strip() for x in item.split("=", 1))
                    consts.setdefault(key, expr)
                    try:
                        value = int(evaluate(expr, consts))
                    except (ValueError, ZeroDivisionError):
                        value = None
                else:
                    key = item.strip()
                    if value is None or not key:
                        continue
                    value += 1
                    consts.setdefault(key, str(value))
    return consts


INT_TYPE = r"(?:unsigned\s+)?(?:int|unsigned|long|short|char|u?int(?:8|16|32|64)_t|size_t)"


def c_value(expr, consts, depth=0):
    """Evaluate a small C arithmetic expression with C's types: an int stays an
    int and a float stays a float. Raise ValueError where Python's arithmetic
    would differ from C's or where the parser is unsure: an integer cast, `%`,
    `/` between two integers (C truncates; Python does not), a hex or binary
    literal, an unsigned literal (C wraps; Python does not), and an integer
    outside the 32-bit range (C overflows; Python does not).

    Known gap: the parser does not track the type of a constant. An `int`
    constant that C initialises from a float expression keeps its float value
    here. No Rack module in the repo has one."""
    if depth > 8:
        raise ValueError(expr)
    e = expr.strip()
    if "%" in e or re.search(r"\(\s*" + INT_TYPE + r"\s*\)|static_cast<\s*" + INT_TYPE + r"\s*>", e):
        raise ValueError(expr)
    if re.search(r"\b0[xXbB]|\b\d+[lL]*[uU]", e):
        raise ValueError(expr)
    e = re.sub(r"\(\s*(?:float|double)\s*\)|static_cast<\s*(?:float|double)\s*>", "", e)
    # 0.5f -> 0.5, 2.f -> 2., 10L -> 10. A literal with a point or an exponent
    # is a float in Python too.
    e = re.sub(r"\b(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)[fFlL]+\b", r"\1", e)
    e = re.sub(r"(\d)[fF](?=\W|$)", r"\1", e)
    e = re.sub(r"\btrue\b", "1", e)
    e = re.sub(r"\bfalse\b", "0", e)

    def sub(m):
        name = m.group(0).split("::")[-1]
        if name not in consts:
            raise ValueError(name)
        return "(" + repr(c_value(consts[name], consts, depth + 1)) + ")"

    e = re.sub(r"\b[A-Za-z_][\w:]*\b", sub, e).strip()
    try:
        tree = ast.parse(e, mode="eval")
    except SyntaxError:
        raise ValueError(expr)

    def walk(n):
        v = step(n)
        if isinstance(v, int) and not -(2**31) <= v < 2**31:
            raise ValueError(expr)
        return v

    def step(n):
        if isinstance(n, ast.Expression):
            return walk(n.body)
        if isinstance(n, ast.Constant) and type(n.value) in (int, float):
            return n.value
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, (ast.USub, ast.UAdd)):
            v = walk(n.operand)
            return -v if isinstance(n.op, ast.USub) else v
        if isinstance(n, ast.BinOp):
            a, b = walk(n.left), walk(n.right)
            if isinstance(n.op, ast.Add):
                return a + b
            if isinstance(n.op, ast.Sub):
                return a - b
            if isinstance(n.op, ast.Mult):
                return a * b
            if isinstance(n.op, ast.Div) and not (isinstance(a, int) and isinstance(b, int)):
                return a / b
        raise ValueError(expr)

    return walk(tree)


def evaluate(expr, consts):
    """c_value() as a JSON number: an int when the value is whole."""
    v = c_value(expr, consts)
    return int(v) if float(v).is_integer() else round(float(v), 6)


def self_check():
    """Prove that evaluate() refuses what Python would get wrong. Run with
    `python3 scripts/_new_web_module.py --self-check`."""
    consts = {"N": "7", "F": "2.5f", "kCount": "24"}
    refuse = ["7 / 2", "N / 2", "(int)(2.7f)", "-7 % 3", "static_cast<int>(F)", "(uint8_t) 3"]
    refuse += ["0x1F", "0xFF", "0b101", "-1u", "0u - 1", "10UL", "65535 * 65535", "2147483647 + 1", "010"]
    accept = {"7.f / 2": 3.5, "(float) N - 1": 6, "kCount - 1": 23, "F * 2": 5, "-0.5f": -0.5, "1e3f": 1000}
    accept.update({"10L": 10, "2.f": 2, "1 / 2.f": 0.5, "65535 * 2": 131070})
    ok = True
    for e in refuse:
        try:
            print(f"FAIL `{e}` gave {evaluate(e, consts)}; it must be refused")
            ok = False
        except (ValueError, ZeroDivisionError):
            print(f"ok   `{e}` is refused")
    for e, want in accept.items():
        try:
            got = evaluate(e, consts)
        except (ValueError, ZeroDivisionError) as err:
            got = f"refused ({err})"
        good = got == want
        ok = ok and good
        print(f"{'ok  ' if good else 'FAIL'} `{e}` = {got}" + ("" if good else f", expected {want}"))
    return 0 if ok else 1


def number(expr, consts, notes, what):
    try:
        return evaluate(expr, consts)
    except (ValueError, ZeroDivisionError, TypeError):
        notes.add(f"{what}: cannot work out the value of `{expr.strip()}`")
        return f"{MARK}: {what}, the value of `{expr.strip()}`"


# ---- the Rack module -------------------------------------------------------


def parse_rack_module(root, name, notes):
    path = os.path.join(root, "rack-plugins", "src", name + ".cpp")
    raw = open(path, encoding="utf-8").read()
    src = strip_comments(raw)
    core_dir = os.path.join(root, "firmwares", "shared", "SynthCore", "src")

    m = re.search(r"(\w+)\s*=\s*createModel<\s*(\w+)\s*,\s*(\w+)\s*>\(\s*\"([^\"]+)\"\s*\)", src)
    if not m:
        fail(f"rack-plugins/src/{name}.cpp has no createModel<...>(\"...\") line, so it is not a Rack module")
    model_var, mod_type, widget_type, slug = m.groups()
    if slug != name:
        fail(f"rack-plugins/src/{name}.cpp registers the slug {slug!r}; a web module needs the file name and slug to agree")

    cores = re.findall(r'#include\s*[<"](\w+)\.h[>"]', src)
    cores = [c for c in cores if os.path.exists(os.path.join(core_dir, c + ".h"))]
    if not cores:
        notes.add("no SynthCore header is included; add the core include to the glue by hand")
    core_texts = [strip_comments(open(os.path.join(core_dir, c + ".h"), encoding="utf-8").read()) for c in cores]
    consts = find_constants([src] + core_texts)

    vectors = {}
    for vm in re.finditer(r"std::vector<\s*std::string\s*>\s+(\w+)\s*=\s*\{", src):
        end = balanced(src, vm.end() - 1, "{", "}")
        items = [c_string(a) for a in split_args(src[vm.end() : end - 1])]
        if all(i is not None for i in items):
            vectors[vm.group(1)] = items

    # The module struct body, for enums, field defaults and config calls.
    sm = re.search(r"\bstruct\s+" + mod_type + r"\s*:\s*(?:public\s+)?(\w+)\s*\{", src)
    if not sm:
        fail(f"cannot find `struct {mod_type}` in rack-plugins/src/{name}.cpp")
    base = sm.group(1)
    body = src[sm.end() - 1 : balanced(src, sm.end() - 1, "{", "}")]
    wm_ = re.search(r"\bstruct\s+" + widget_type + r"\b[^{]*\{", src)
    widget = src[wm_.end() - 1 : balanced(src, wm_.end() - 1, "{", "}")] if wm_ else ""
    if not widget:
        notes.add(f"cannot find `struct {widget_type}`; no widget positions were read")

    enums = {}
    for kind in ("ParamId", "InputId", "OutputId", "LightId"):
        em = re.search(r"\benum\s+" + kind + r"\s*\{([^}]*)\}", body)
        names = []
        if em:
            for item in split_args(em.group(1)):
                if item.endswith("_LEN") or not item:
                    continue
                if "=" in item:
                    notes.add(f"{kind} entry `{item}` sets its own value; check every index after it")
                    item = item.split("=")[0].strip()
                mm = re.fullmatch(r"ENUMS\(\s*(\w+)\s*,\s*(.+)\)", item)
                if mm:
                    count = number(mm.group(2), consts, notes, f"ENUMS({mm.group(1)})")
                    if not isinstance(count, int):
                        fail(f"cannot count the entries of {item}; write this web module by hand")
                    names += [f"{mm.group(1)}_{k}" for k in range(count)]
                    notes.add(f"{kind} uses ENUMS({mm.group(1)}, ...); the entries are named {mm.group(1)}_0 and up")
                else:
                    names.append(item)
        enums[kind] = names

    configs = {}
    for fn in ("configParam", "configSwitch", "configButton", "configInput", "configOutput", "configLight"):
        for args in calls(src, fn):
            if args:
                ident = last_ident(args[0])
                if ident in configs:
                    notes.add(f"{ident} has a config call added twice; the parser used the first")
                configs.setdefault(ident, (fn, args))
    for qm in re.finditer(r"\bconfig(?:Param|Switch)\s*<\s*(\w+)\s*>\s*\(\s*(?:\w+::)?(\w+)", src):
        notes.add(f"{qm.group(2)} uses its own {qm.group(1)} for the value text; the page shows the plain value")

    widgets = {}
    pat = re.compile(
        r"add(?:Param|Input|Output|Child)\(\s*create(Param|Input|Output|Light)Centered<(.+?)>\(\s*"
        r"mm2px\(\s*Vec\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)\s*\)\s*,\s*module\s*,\s*(?:\w+::)?(\w+)\s*\)\s*\)"
    )
    for wmatch in pat.finditer(widget):
        group, tmpl, x, y, ident = wmatch.groups()
        if ident in widgets:
            notes.add(f"{ident} has a panel widget added twice; the parser used the first")
            continue
        widgets[ident] = {
            "group": group,
            "tmpl": tmpl,
            "x": number(x, consts, notes, f"x of {ident}"),
            "y": number(y, consts, notes, f"y of {ident}"),
        }
    unread = len(re.findall(r"create(?:Param|Input|Output|Light)Centered<", widget)) - len(pat.findall(widget))
    if unread > 0:
        notes.add(
            f"{unread} widget line(s) do not have the form add*(create*Centered<...>(mm2px(Vec(x, y)), module, ID)) "
            "(built in a loop or from a variable); their controls or jacks are missing from the JSON"
        )

    svg = None
    for sm2 in re.finditer(r'"res/([^"]+\.svg)"', widget):
        if sm2.group(1) != "mod2-generic.svg":
            svg = sm2.group(1)
            break

    menu = []
    cm = re.search(r"\bappendContextMenu\s*\([^)]*\)\s*(?:override\s*)?\{", widget)
    if cm:
        mbody = widget[cm.end() - 1 : balanced(widget, cm.end() - 1, "{", "}")]
        for fn in re.findall(r"\b(create\w*(?:MenuItem|Submenu\w*|MenuLabel))\s*\(", mbody):
            if fn not in ("createIndexPtrSubmenuItem", "createIndexSubmenuItem", "createBoolPtrMenuItem"):
                notes.add(f"the right-click menu uses {fn}(), which the parser does not read; add a setting by hand if needed")
        for args in calls(mbody, "createIndexPtrSubmenuItem"):
            menu.append(("indexptr", args))
        for args in calls(mbody, "createIndexSubmenuItem"):
            menu.append(("index", args))
        for args in calls(mbody, "createBoolPtrMenuItem"):
            menu.append(("boolptr", args))
        menu.sort(key=lambda item: mbody.find(item[1][0]))

    return {
        "path": path,
        "slug": slug,
        "model_var": model_var,
        "type": mod_type,
        "base": base,
        "cores": cores,
        "consts": consts,
        "vectors": vectors,
        "body": body,
        "enums": enums,
        "configs": configs,
        "widgets": widgets,
        "svg": svg,
        "menu": menu,
    }


# ---- the Rack build --------------------------------------------------------


def check_in_rack_build(root, name):
    """Refuse a module that any exclusion place marks as excluded."""
    reasons = exclusion_reasons(root, name)
    if reasons:
        fail(f"{name} is excluded from the Rack build, so it gets no web module: " + "; ".join(reasons))
    pj = json.load(open(os.path.join(root, "plugin.json"), encoding="utf-8"))
    return next(m for m in pj["modules"] if m["slug"] == name)


# ---- the description (JSON) ------------------------------------------------


def platform(name):
    return name.split("-")[0] if name.split("-")[0] in JACK_LABELS else None


def jack_label(name, w):
    table = JACK_LABELS.get(platform(name) or "", {})
    for (x, y), label in table.items():
        if isinstance(w["x"], (int, float)) and isinstance(w["y"], (int, float)):
            if abs(w["x"] - x) < 0.05 and abs(w["y"] - y) < 0.05:
                return label
    return None


def kind_hint(label, allowed, output=False):
    low = (label or "").lower()
    guess = None
    if re.search(r"v\s*/\s*oct", low):
        guess = "voct"
    elif re.search(r"trig|clock|clk|reset", low):
        guess = "gate" if output else "trigger"
    elif re.search(r"gate", low):
        guess = "gate"
    elif re.search(r"audio", low):
        guess = "audio"
    text = f"{MARK}: one of {allowed}"
    return text + (f" (the label suggests {guess})" if guess else "")


def control_entry(rack, ident, index, notes):
    w = rack["widgets"][ident]
    fn, args = rack["configs"].get(ident, (None, []))
    consts = rack["consts"]
    tmpl = w["tmpl"]
    if "Latch" in tmpl:
        ctype = "latch"
    elif "Button" in tmpl:
        ctype = "button"
    elif "Knob" in tmpl or "Trimpot" in tmpl:
        ctype = "knob"
        if "Trimpot" in tmpl:
            notes.add(f"control {index} ({ident}) is a Trimpot on the Rack panel; the page draws a full-size knob")
    else:
        ctype = f"{MARK}: knob, button or latch (the Rack widget is {tmpl})"
        notes.add(f"control {index} ({ident}) uses the widget {tmpl}, which the parser does not know")

    label = None
    if fn == "configButton" and len(args) >= 2:
        label = c_string(args[1])
    elif fn in ("configParam", "configSwitch") and len(args) >= 5:
        label = c_string(args[4])
    if label is None:
        notes.add(f"control {index} ({ident}) has no config call with a plain string label")
        label = f"{MARK}: name of control {index} ({ident})"

    entry = {"index": index, "name": label, "type": ctype, "x": w["x"], "y": w["y"]}
    if ctype == "button":
        if fn != "configButton":
            notes.add(f"control {index} ({ident}) is a button widget but is set up with {fn}(); check its type")
        return entry
    if fn not in ("configParam", "configSwitch") or len(args) < 4:
        notes.add(f"control {index} ({ident}) has no configParam/configSwitch call; fill in its range by hand")
        entry["default"] = f"{MARK}: default of control {index}"
        return entry
    lo = number(args[1], consts, notes, f"min of control {index}")
    hi = number(args[2], consts, notes, f"max of control {index}")
    default = number(args[3], consts, notes, f"default of control {index}")
    if ctype == "latch":
        if (lo, hi) != (0, 1):
            notes.add(f"control {index} ({ident}) is a latch with the range {lo}..{hi}; a latch is 0 or 1")
        entry["default"] = default
        if fn != "configSwitch" or len(args) < 6:
            return entry
        # The Rack switch names its states in value order, so label 0 is the
        # latch off and label 1 is the latch on. The page shows "off" and "on"
        # for a latch with no choices, so the labels "Off" and "On" add nothing.
        labels = string_list(args[5], rack["vectors"])
        if labels is None:
            notes.add(f"control {index} ({ident}): cannot read the latch labels `{args[5]}`; the page shows only on and off")
        elif len(labels) != 2:
            shown = " / ".join(labels)
            notes.add(
                f"control {index} ({ident}) is a latch with {len(labels)} labels ({shown}); "
                "its choices need exactly two, so the page shows only on and off"
            )
        elif labels != ["Off", "On"]:
            entry["choices"] = labels
        return entry
    entry.update({"min": lo, "max": hi, "default": default})
    snap = fn == "configSwitch" or re.search(
        r"getParamQuantity\(\s*(?:\w+::)?" + ident + r"\s*\)\s*->\s*snapEnabled\s*=\s*true", rack["body"]
    )
    if snap:
        entry["snap"] = True
    if fn == "configSwitch" and len(args) >= 6:
        choices = string_list(args[5], rack["vectors"])
        if choices is None:
            notes.add(f"control {index} ({ident}): cannot read the switch labels `{args[5]}`")
            entry["choices"] = f"{MARK}: the labels of control {index}"
        else:
            entry["choices"] = choices
    if fn == "configParam":
        unit = c_string(args[5]) if len(args) >= 6 else None
        if unit:
            entry["unit"] = unit.strip()
        disp_base = number(args[6], consts, notes, f"display base of control {index}") if len(args) >= 7 else 0
        mult = number(args[7], consts, notes, f"display multiplier of control {index}") if len(args) >= 8 else 1
        offset = number(args[8], consts, notes, f"display offset of control {index}") if len(args) >= 9 else 0
        if disp_base != 0:
            notes.add(f"control {index} ({ident}) has a display base of {disp_base}; the page shows only a linear scale")
        if offset != 0:
            notes.add(f"control {index} ({ident}) has a display offset of {offset}; the page ignores it")
        if mult != 1:
            entry["displayScale"] = mult
    return entry


def credit(root, name, notes):
    """The JSON credit: the licence from the firmware's LICENSE.md, and FILL IN
    for the text and the link, with that file's first paragraph as a hint."""
    text = f"{MARK}: '<Module> by <author>, from <project>'. See the License block in rack-plugins/src/{name}.cpp"
    c = {
        "text": text,
        "url": f"{MARK}: link to the upstream project",
        "license": f"{MARK}: the upstream license name",
        "licenseUrl": f"{MARK}: link to the license text",
    }
    lic = firmware_license(root, name)
    if lic is None:
        notes.add(f"no firmwares/*/{name}/LICENSE.md; fill in the credit license from the firmware's own notice")
        return c
    path, heading, para = lic
    c["text"] = f"{text}. {path} says: {para}" if para else text
    if heading in LICENSES:
        c["license"], c["licenseUrl"] = LICENSES[heading]
    else:
        notes.add(f'{path} starts with "{heading}", which is not a licence the script knows; fill in the credit license')
    return c


def build(root, name, notes):
    rack = parse_rack_module(root, name, notes)
    pj_entry = check_in_rack_build(root, name)
    if rack["base"] not in ("Module", "Mod2Module"):
        notes.add(f"the Rack module extends {rack['base']}, not Module or Mod2Module")
    consts, widgets, configs = rack["consts"], rack["widgets"], rack["configs"]
    params = rack["enums"]["ParamId"]

    # Settings: one per menu item that the parser can read.
    settings, setting_params = [], set()
    for kind, args in rack["menu"]:
        label = c_string(args[0]) if args else None
        if label is None:
            notes.add(f"a right-click menu item has no plain string label: `{args[0] if args else ''}`")
            continue
        s = {"name": label, "kind": kind}
        if kind == "boolptr":
            s["choices"] = ["Off", "On"]
            s["field"] = last_ident(args[2]) if len(args) >= 3 else None
        else:
            s["choices"] = string_list(args[1], rack["vectors"]) if len(args) >= 2 else None
            if kind == "indexptr":
                s["field"] = last_ident(args[2]) if len(args) >= 3 else None
            else:
                pm = re.search(r"params\[\s*(?:\w+::)?(\w+)\s*\]", args[2]) if len(args) >= 3 else None
                setter = (
                    re.search(r"params\[\s*(?:\w+::)?(\w+)\s*\]\.setValue\(\s*(.*?)\s*\)\s*;", args[3])
                    if len(args) >= 4
                    else None
                )
                im = re.search(r"\(\s*int\s+(\w+)\s*\)", args[3]) if len(args) >= 4 else None
                plain = im and setter and re.fullmatch(
                    r"(?:\(\s*float\s*\)\s*|static_cast<\s*float\s*>\s*|float\s*)?\(?\s*" + im.group(1) + r"\s*\)?",
                    setter.group(2),
                )
                if pm and setter and pm.group(1) == setter.group(1) and pm.group(1) in params and plain:
                    s["param"] = pm.group(1)
                elif pm and setter and pm.group(1) == setter.group(1) and pm.group(1) in params:
                    s["custom"] = True
                    notes.add(
                        f'setting "{label}" sets {pm.group(1)} to `{setter.group(2)}`, not the plain index; '
                        "write its glue by hand"
                    )
                else:
                    s["custom"] = True
                    notes.add(f'setting "{label}" uses its own getter and setter in the menu; write its glue by hand')
        if s.get("param") in widgets:
            notes.add(f'menu item "{label}" sets {s["param"]}, which has a panel widget; it is a control, not a setting')
            continue
        if s["choices"] is None:
            notes.add(f'setting "{label}": cannot read its choices')
            s["choices"] = f"{MARK}: the choices of setting {label}"
        # Default value.
        if "param" in s:
            setting_params.add(s["param"])
            cfg = configs.get(s["param"])
            if cfg and cfg[0] in ("configParam", "configSwitch") and len(cfg[1]) >= 4:
                s["default"] = number(cfg[1][3], consts, notes, f'default of setting "{label}"')
                if isinstance(s["choices"], str) and cfg[0] == "configSwitch" and len(cfg[1]) >= 6:
                    s["choices"] = string_list(cfg[1][5], rack["vectors"]) or s["choices"]
            else:
                s["default"] = f"{MARK}: default of setting {label}"
        elif s.get("field"):
            fm = re.search(r"\b([\w:]+)\s+" + s["field"] + r"\s*=\s*([^;]+);", rack["body"])
            if fm:
                s["ctype"] = fm.group(1)
                s["default_expr"] = fm.group(2).strip()
                s["default"] = number(fm.group(2), consts, notes, f'default of setting "{label}"')
            else:
                s["ctype"] = "int"
                s["default_expr"] = "0"
                notes.add(f'setting "{label}": cannot find the field {s["field"]} and its start value')
                s["default"] = f"{MARK}: default of setting {label}"
        else:
            s["default"] = f"{MARK}: default of setting {label}"
        settings.append(s)
    for i, s in enumerate(settings):
        s["index"] = i

    controls = []
    for i, p in enumerate(params):
        if p in widgets:
            controls.append(control_entry(rack, p, i, notes))
        elif p not in setting_params:
            notes.add(f"param {i} ({p}) has no panel widget and no menu item the parser reads; the web module cannot reach it")

    def jacks(kind, enum, output):
        out = []
        for i, j in enumerate(rack["enums"][enum]):
            if j not in widgets:
                notes.add(f"{kind} {i} ({j}) has no jack on the panel; the JSON leaves it out and the glue keeps its index")
                continue
            w = widgets[j]
            cfg = configs.get(j)
            label = c_string(cfg[1][1]) if cfg and len(cfg[1]) >= 2 else None
            short = jack_label(name, w)
            if short is None:
                notes.add(f"{kind} {i} ({j}): its hole is not a known MOD1 or MOD2 jack; fill in its short label")
                short = f"{MARK}: panel label of {kind} {i}"
            if label is None:
                notes.add(f"{kind} {i} ({j}) has no config call with a plain string label")
                jname = f"{MARK}: name of {kind} {i} ({j})"
            else:
                jname = label
                rest = jname[len(short) + 1 :] if jname.startswith(short + " ") else ""
                # Drop the panel label only when a word is left, so that
                # "IN1 (sync — unused)" keeps its label.
                if not short.startswith(MARK) and re.match(r"[A-Za-z0-9]", rest):
                    jname = rest[:1].upper() + rest[1:]
            if label and "unused" in label.lower():
                notes.add(f"{kind} {i} ({j}) is labeled \"{label}\"; leave it out of the JSON if the Rack module ignores it")
            e = {"index": i, "name": jname, "short": short}
            e["kind"] = kind_hint(label, OUTPUT_KINDS if output else INPUT_KINDS, output)
            if output:
                e["range"] = f"{MARK}: [low, high] in volts, the clamp of this output in process()"
            e["x"], e["y"] = w["x"], w["y"]
            out.append(e)
        return out

    inputs = jacks("input", "InputId", False)
    outputs = jacks("output", "OutputId", True)

    lights = []
    for i, l in enumerate(rack["enums"]["LightId"]):
        if l not in widgets:
            notes.add(f"light {i} ({l}) has no widget on the panel; the JSON leaves it out")
            continue
        w = widgets[l]
        cfg = configs.get(l)
        label = c_string(cfg[1][1]) if cfg and len(cfg[1]) >= 2 else None
        color = next((c for k, c in LIGHT_COLORS.items() if k in w["tmpl"]), None)
        if color is None:
            notes.add(f"light {i} ({l}) uses {w['tmpl']}; fill in its color")
            color = f"{MARK}: color of light {i}"
        lights.append(
            {
                "index": i,
                "name": label or f"{MARK}: what light {i} ({l}) shows",
                "x": w["x"],
                "y": w["y"],
                "color": color,
            }
        )

    panel = {"svg": rack["svg"] or f"{MARK}: panel SVG file name"}
    if rack["svg"] is None:
        notes.add("cannot find the panel SVG in the widget")
    elif rack["svg"] != name + ".svg":
        notes.add(f"the panel is res/{rack['svg']}, but the Makefile copies res/{name}.svg for the page")
    svg_path = os.path.join(root, "rack-plugins", "res", rack["svg"] or "")
    if rack["svg"] and os.path.exists(svg_path):
        head = open(svg_path, encoding="utf-8").read(4000)
        tag = re.search(r"<svg\b[^>]*>", head)
        for dim in ("width", "height"):
            dm = re.search(r"\b" + dim + r'="([\d.]+)mm"', tag.group(0) if tag else "")
            if dm:
                v = float(dm.group(1))
                panel[dim] = int(v) if v.is_integer() else v
            else:
                notes.add(f"the panel SVG gives no {dim} in mm")
                panel[dim] = f"{MARK}: panel {dim} in mm"

    desc = {
        "slug": name,
        "name": pj_entry.get("name") or f"{MARK}: display name",
        "description": f"{MARK}: one sentence for the page. plugin.json says: {pj_entry.get('description', '')}",
        "panel": panel,
        "controls": controls,
        "settings": [{k: s[k] for k in ("index", "name", "default", "choices")} for s in settings],
        "lights": lights,
        "inputs": inputs,
        "outputs": outputs,
        "credit": credit(root, name, notes),
        "glueLicense": "MIT",
    }
    return rack, desc, settings


# ---- output: JSON in the layout Prettier gives -----------------------------


def to_json(value, indent=0, prefix=0, width=120):
    """JSON text. A list or object stays on one line when the whole line, with
    its key (`prefix` characters) and a comma, fits in `width`."""

    def flat(v):
        if isinstance(v, dict):
            return "{ " + ", ".join(f"{json.dumps(k)}: {flat(x)}" for k, x in v.items()) + " }" if v else "{}"
        if isinstance(v, list):
            return "[" + ", ".join(flat(x) for x in v) + "]"
        return json.dumps(v, ensure_ascii=False)

    one = flat(value)
    if not isinstance(value, (dict, list)) or not value or (indent > 0 and indent + prefix + len(one) + 1 <= width):
        return one
    pad, inner = " " * indent, " " * (indent + 2)
    if isinstance(value, dict):
        rows = []
        for k, v in value.items():
            key = f"{json.dumps(k)}: "
            rows.append(inner + key + to_json(v, indent + 2, len(key), width))
        return "{\n" + ",\n".join(rows) + "\n" + pad + "}"
    rows = [inner + to_json(v, indent + 2, 0, width) for v in value]
    return "[\n" + ",\n".join(rows) + "\n" + pad + "]"


# ---- output: the glue ------------------------------------------------------


def enum_name(ident, suffix, new):
    return (ident[: -len(suffix)] if ident.endswith(suffix) else ident) + new


def upper_snake(field):
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", field).upper()


def c_float(v):
    return f"{v}.f" if isinstance(v, int) else f"{v!r}f"


def c_expr(expr, consts, prefer_number=False):
    """A C++ expression the glue can compile. A Rack constant that is not in a
    core (a struct member, a static in the Rack file) does not exist in the
    glue, so use its value. An expression made of sc:: names and numbers
    compiles as it is, and reads better than a bare number."""
    expr = expr.strip()
    names = re.findall(r"\b[A-Za-z_][\w:]*\b", re.sub(r"\(\s*float\s*\)|\b\d+\.?\d*[fF]?\b", "", expr))
    if not prefer_number and all(n.startswith("sc::") for n in names):
        return expr
    try:
        return c_float(evaluate(expr, consts))
    except (ValueError, ZeroDivisionError, TypeError):
        return expr


def glue(name, rack, desc, settings, notes):
    params = rack["enums"]["ParamId"]
    ins, outs, lts = (rack["enums"][k] for k in ("InputId", "OutputId", "LightId"))
    ctl = {p: enum_name(p, "_PARAM", "_CONTROL") for p in params}
    cfgs = rack["configs"]
    consts = rack["consts"]
    L = []
    w = L.append

    w('#include "web_module.h"')
    for c in rack["cores"]:
        w(f"#include <{c}.h>  // Shared core (also used by the firmware and the Rack module)")
    w("")
    w(
        f'#error "{name} web module is unfinished: copy process() and onReset() from '
        f'rack-plugins/src/{name}.cpp, write the header comment, then delete this line. '
        f'See the steps that scripts/new-web-module.fish printed."'
    )
    w("")
    w("/*")
    w(f"\t{desc['name']} web module: {MARK}: one line on what it does.")
    w("")
    w(f"\tThis glue file mirrors rack-plugins/src/{name}.cpp. The algorithm lives in")
    w(f"\tthe core; this file owns only the web module's I/O. When the Rack")
    w("\tmodule's process() changes, change this file to match.")
    w("")
    w("\tIndices of the fixed interface (web_module.h). The JSON file beside this one")
    w("\tgives the same list with names, defaults and panel positions:")
    for c in desc["controls"]:
        w(f"\t\tcontrol {c['index']}  {ctl[params[c['index']]]:<16} -> {c['name']}")
    for s in settings:
        w(f"\t\tsetting {s['index']}  {'':<16} -> {s['name']}")
    for j in desc["inputs"]:
        w(f"\t\tinput {j['index']}    {ins[j['index']]:<16} -> {j['name']}")
    for j in desc["outputs"]:
        w(f"\t\toutput {j['index']}   {outs[j['index']]:<16} -> {j['name']}")
    for l in desc["lights"]:
        w(f"\t\tlight {l['index']}    {lts[l['index']]}")
    w("")
    w("\tcontrols[] holds each control in the Rack param's own range, so the copy")
    w("\tof process() reads controls[X_CONTROL] where the Rack module reads")
    w("\tparams[X_PARAM].getValue().")
    w("")
    if notes:
        w("\tThe scaffold was not sure of these. Settle each one, then delete its line:")
        for n in notes:
            lines = textwrap.wrap(f"{MARK}: check {n}", 72)
            w("\t\t" + lines[0])
            for more in lines[1:]:
                w("\t\t  " + more)
        w("")
    w(f"\tDivergences: {MARK}: what the web module does differently from the Rack")
    w("\tmodule (settings do not persist; controls change once per block).")
    w("")
    w("\tLicense:")
    w(f"\t{MARK}: the core's license and upstream credit, as in the Rack module.")
    w(f"\tThe glue in this file is MIT License, Copyright (c) {datetime.date.today().year} Madelyn Yeary, see")
    w("\track-plugins/LICENSE.md.")
    w("*/")
    w("")
    w("namespace {")
    w("")

    def enum(tname, names, length):
        items = ", ".join(names + [length])
        w(f"enum {tname} {{ {items} }};")

    enum("ControlId", [ctl[p] for p in params], "CONTROLS_LEN")
    set_names = []
    for s in settings:
        base = s.get("param") or s.get("field") or re.sub(r"\W+", "_", s["name"]).strip("_")
        set_names.append(enum_name(upper_snake(base) if not s.get("param") else base, "_PARAM", "") + "_SETTING")
    if settings:
        enum("SettingId", set_names, "SETTINGS_LEN")
    enum("InputId", ins, "INPUTS_LEN")
    enum("OutputId", outs, "OUTPUTS_LEN")
    enum("LightId", lts, "LIGHTS_LEN")
    w("")

    defaults = []
    for p in params:
        fn, args = cfgs.get(p, (None, []))
        d = args[3] if fn in ("configParam", "configSwitch") and len(args) >= 4 else "0.f"
        defaults.append(c_expr(d, consts, prefer_number=True))
    w("// Defaults match the Rack module's config*() defaults.")
    w(f"float controls[CONTROLS_LEN] = {{{', '.join(defaults)}}};" if params else "float controls[1];")
    for s in settings:
        if s.get("field"):
            ctype = "bool" if s.get("ctype") == "bool" else "int"
            w(f"{ctype} {s['field']} = {c_expr(s.get('default_expr', '0'), consts)};")
    w("float dt = 1.f / 48000.f;")
    w("")
    if ins:
        w("float inputs[INPUTS_LEN][WM_BLOCK];")
    if outs:
        w("float outputs[OUTPUTS_LEN][WM_BLOCK];")
    if lts:
        w("float lights[LIGHTS_LEN];")
    if settings:
        w("")
        w("int clampi(int x, int lo, int hi) {")
        w("\treturn x < lo ? lo : (x > hi ? hi : x);")
        w("}")
    w("")
    w("}  // namespace")
    w("")
    w("void wm_init(float sampleRate) {")
    w("\tdt = 1.f / (sampleRate > 0.f ? sampleRate : 48000.f);")
    w("\twm_reset();")
    w("}")
    w("")
    w("// Copy the Rack module's onReset() here, and reset each trigger.")
    w("void wm_reset() {")
    for s, sid in zip(settings, set_names):
        if s.get("field"):
            w(f"\t{s['field']} = {c_expr(s.get('default_expr', '0'), consts)};")
        elif s.get("param"):
            fn, args = cfgs.get(s["param"], (None, []))
            d = args[3] if len(args) >= 4 else "0.f"
            w(f"\tcontrols[{ctl[s['param']]}] = {c_expr(d, consts, prefer_number=True)};")
    if lts:
        w("\tfor (float& l : lights) l = 0.f;")
    w("}")
    w("")

    scaled = []
    for c in desc["controls"]:
        p = params[c["index"]]
        fn, args = cfgs.get(p, (None, []))
        if c["type"] == "knob" and fn in ("configParam", "configSwitch") and len(args) >= 3:
            lo, hi = c_expr(args[1], consts), c_expr(args[2], consts)
            if (c.get("min"), c.get("max")) != (0, 1):
                expr = f"v * ({hi})" if c.get("min") == 0 else f"({lo}) + v * (({hi}) - ({lo}))"
                scaled.append((ctl[p], c.get("min"), c.get("max"), expr))
    if scaled:
        w("// The page sends each control as 0..1. Scale the controls whose Rack")
        w("// range is not 0..1 back to that range.")
    w("void wm_set_control(int i, float v01) {")
    w("\tif (i < 0 || i >= CONTROLS_LEN) return;")
    w("\tconst float v = v01 < 0.f ? 0.f : (v01 > 1.f ? 1.f : v01);")
    w("\tcontrols[i] = v;")
    for cid, lo, hi, expr in scaled:
        w(f"\tif (i == {cid}) controls[i] = {expr};  // {lo}..{hi} in the Rack module")
    for p in params:
        if p not in rack["widgets"]:
            fn, args = cfgs.get(p, (None, []))
            if fn in ("configParam", "configSwitch") and len(args) >= 3:
                rng = f"{args[1].strip()}..{args[2].strip()}"
            else:
                rng = "0..1, a button" if fn == "configButton" else "unknown"
            w(f"\t// {MARK}: check {ctl[p]} has no panel widget (Rack range {rng}). If you add it")
            w("\t// to the JSON as a control, scale it here to its Rack range.")
    w("}")
    w("")
    w("void wm_set_setting(int i, int v) {")
    if not settings:
        w("\t(void) i;")
        w("\t(void) v;")
    for s, sid in zip(settings, set_names):
        n = len(s["choices"]) if isinstance(s["choices"], list) else 0
        top = f"{n - 1}" if n else f"0 /* {MARK}: number of choices - 1 */"
        if s.get("field") and s.get("ctype") == "bool":
            w(f"\tif (i == {sid}) {s['field']} = v != 0;")
        elif s.get("field"):
            w(f"\tif (i == {sid}) {s['field']} = clampi(v, 0, {top});")
        elif s.get("param"):
            w(f"\tif (i == {sid}) controls[{ctl[s['param']]}] = (float) clampi(v, 0, {top});")
        else:
            w(f"\tif (i == {sid}) {{ /* {MARK}: copy the menu item's setter */ }}")
    w("}")
    w("")
    w("int wm_get_setting(int i) {")
    if not settings:
        w("\t(void) i;")
    for s, sid in zip(settings, set_names):
        if s.get("field"):
            w(f"\tif (i == {sid}) return (int) {s['field']};")
        elif s.get("param"):
            w(f"\tif (i == {sid}) return (int) roundf(controls[{ctl[s['param']]}]);")
        else:
            w(f"\tif (i == {sid}) return 0;  // {MARK}: copy the menu item's getter")
    w("\treturn 0;")
    w("}")
    w("")
    w("float* wm_input(int i) {")
    w("\treturn (i >= 0 && i < INPUTS_LEN) ? inputs[i] : nullptr;" if ins else "\t(void) i;\n\treturn nullptr;")
    w("}")
    w("")
    w("float* wm_output(int i) {")
    w("\treturn (i >= 0 && i < OUTPUTS_LEN) ? outputs[i] : nullptr;" if outs else "\t(void) i;\n\treturn nullptr;")
    w("}")
    w("")
    w("float wm_light(int i) {")
    w("\treturn (i >= 0 && i < LIGHTS_LEN) ? lights[i] : 0.f;" if lts else "\t(void) i;\n\treturn 0.f;")
    w("}")
    w("")
    w(f"// {MARK}: copy the Rack module's process() into this loop. Read")
    w("// inputs[X_INPUT][s] for inputs[X_INPUT].getVoltage(), write outputs[X_OUTPUT][s]")
    w("// for setVoltage(), lights[X_LIGHT] for setBrightness(), and use dt for")
    w("// args.sampleTime. Use wm::SchmittTrigger and wm::BooleanTrigger for the Rack")
    w("// triggers. Edge tests on controls can run once per block, before the loop.")
    w("void wm_process(int n) {")
    w("\tif (n > WM_BLOCK) n = WM_BLOCK;")
    w("\tfor (int s = 0; s < n; s++) {")
    w("\t}")
    w("}")
    return "\n".join(L) + "\n"


# ---- main ------------------------------------------------------------------


def main():
    args = sys.argv[1:]
    if args == ["--self-check"]:
        sys.exit(self_check())
    dry = "--dry-run" in args
    args = [a for a in args if a != "--dry-run"]
    if len(args) != 2 or args[1].startswith("-"):
        print(USAGE, file=sys.stderr)
        sys.exit(2)
    root, name = args
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)+", name):
        print(f"ERROR: {name!r} is not a kebab-case module name such as mod1-lfo", file=sys.stderr)
        print(USAGE, file=sys.stderr)
        sys.exit(2)
    problem = scope_problem(name)
    if problem:
        fail(f"{name} gets no web module: {problem}.")
    rack_cpp = os.path.join(root, "rack-plugins", "src", name + ".cpp")
    if not os.path.exists(rack_cpp):
        fail(f"rack-plugins/src/{name}.cpp does not exist. A web module mirrors a Rack module of the same name.")
    out_cpp = os.path.join(root, "web", "modules", name + ".cpp")
    out_json = os.path.join(root, "web", "modules", name + ".json")
    if not dry:
        for p in (out_cpp, out_json):
            if os.path.exists(p):
                fail(f"{os.path.relpath(p, root)} already exists. This script never overwrites a file.")

    notes = Notes()
    rack, desc, settings = build(root, name, notes)
    json_text = to_json(desc) + "\n"
    cpp_text = glue(name, rack, desc, settings, notes.items)

    if dry:
        print(f"===== web/modules/{name}.json")
        print(json_text, end="")
        print(f"===== web/modules/{name}.cpp")
        print(cpp_text, end="")
    else:
        # Write both or neither: check again just before writing.
        for p in (out_cpp, out_json):
            if os.path.exists(p):
                fail(f"{os.path.relpath(p, root)} already exists. This script never overwrites a file.")
        with open(out_json, "x", encoding="utf-8") as f:
            f.write(json_text)
        with open(out_cpp, "x", encoding="utf-8") as f:
            f.write(cpp_text)
        prettier = os.path.join(root, "web", "node_modules", ".bin", "prettier")
        if os.path.exists(prettier):
            subprocess.run([prettier, "--write", "--log-level", "warn", out_json], cwd=os.path.join(root, "web"))

    markers = json_text.count(MARK)
    log = sys.stderr if dry else sys.stdout
    if not dry:
        print(f"Scaffolded the {name} web module:", file=log)
        print(f"  + web/modules/{name}.json   ({markers} \"{MARK}\" values)", file=log)
        print(f"  + web/modules/{name}.cpp    (starts with an #error line; {cpp_text.count(MARK)} \"{MARK}\" lines)", file=log)
    print(
        f"\nRead from rack-plugins/src/{name}.cpp: {len(desc['controls'])} controls, {len(settings)} settings, "
        f"{len(desc['lights'])} lights, {len(desc['inputs'])} inputs, {len(desc['outputs'])} outputs.",
        file=log,
    )
    if notes.items:
        print("\nThe parser could not read or could not be sure of these. The glue header lists", file=log)
        print(f"each one as a \"{MARK}: check\" line. Settle each one:", file=log)
        for n in notes.items:
            print(f"  - {n}", file=log)
    print(
        f"""
The web module is not finished. The build and the tests fail until you do these steps:
  - `make web-wasm` fails on the #error line in the glue.
  - `pnpm test` fails while the JSON or the glue holds a "{MARK}" marker.

Steps, in order:
  1. In web/modules/{name}.cpp, copy the Rack module's process() into wm_process()
     and its onReset() into wm_reset(). Follow the comment above wm_process().
  2. Write the glue's header comment: the one-line summary, the divergences and
     the license. Settle each "{MARK}: check" line and delete it. Replace every
     other "{MARK}" in the glue.
  3. Delete the #error line.
  4. In web/modules/{name}.json, replace every "{MARK}" value: the description,
     each input and output kind, each output range (the clamp in process()),
     each light name, and the credit text and link. The credit license comes
     from the firmware's LICENSE.md; check it.{" Check the items listed above." if notes.items else ""}
  5. Run `make web-wasm`, then in web/: `pnpm test` and `pnpm format`.
  6. Add tests for this module's own behavior to web/tests/unit/wasm.test.js,
     as the mod2-chordal and mod1-butterfly blocks do.
  7. Run scripts/check-vcv.fish. The module leaves the list of Rack modules
     with no web module.""",
        file=log,
    )


if __name__ == "__main__":
    main()
