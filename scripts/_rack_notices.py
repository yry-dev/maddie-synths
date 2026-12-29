#!/usr/bin/env python3
"""Write the LICENSES/ folder that the VCV Rack package ships (issue #52).
Helper for rack-plugins/Makefile, which runs it before `make dist`.

Usage: _rack_notices.py <repo_root> <out_dir> [--mi-lib-dir DIR] <source.cpp>...

<source.cpp>... is the Makefile's SOURCES: src/*.cpp minus WIP_SOURCES. The
helper writes two files into <out_dir>:

  Apache-2.0.txt      an unchanged copy of the repo's LICENSES/Apache-2.0.txt
  UPSTREAM-NOTICES.md the notices of the upstream code in the build

and, when a module in the build is under GPLv3, a third:

  GPL-3.0.txt         an unchanged copy of the repo's LICENSES/GPL-3.0.txt

UPSTREAM-NOTICES.md joins, each under its own heading:
  - firmwares/shared/SynthCore/LICENSE.md, the licence of the shared cores
    that every module compiles;
  - the LICENSE.md of each firmware whose Rack module is in the build and
    whose licence asks for a notice (MIT or Apache 2.0). The helper finds a
    module's firmware by its name: src/<name>.cpp ports firmwares/**/<name>/.
    CC0 asks for no notice. A GPLv3 firmware (MOD2 Braids and Tides) gets a
    notice only when its Rack module holds code from the GPL wrapper. The
    helper tells by the cores: a module is under GPLv3 when it includes a
    SynthCore header that names the GNU General Public License as its own
    licence. Tiny Braids does (BraidsCore.h); Tiny Tides does not;
  - with --mi-lib-dir, the notice of each fetched Mutable Instruments library
    (STMLIB, TIDES, BRAIDS): its LICENSE file, the copyright lines of the
    library files that the Rack sources include, and the MIT permission text
    as those files state it. The Makefile passes it only when it compiles
    that code.

The helper stops with an error, and writes nothing, when a file it needs is
missing, when a module in the build has no firmware LICENSE.md, when a
LICENSE.md names a licence it does not know, when an MIT notice lacks the MIT
permission text, or when a compiled Mutable Instruments file has a copyright
line but no MIT permission text and does not let anyone use it without
restriction. It never writes
licence text of its own.
"""
# License: MIT, Copyright (c) 2026 Madelyn Yeary. See LICENSE.md at the repo root.

import os
import re
import shutil
import sys

MI_LIBS = ("STMLIB", "TIDES", "BRAIDS")
MIT_PERMISSION = "Permission is hereby granted, free of charge"
# First line of a firmware LICENSE.md -> include it in the notices file?
LICENCE_TITLES = {
    "# MIT License": True,
    "# Apache License 2.0": True,
    "# CC0 1.0 Universal (CC0 1.0) Public Domain Dedication": False,
    # Only for a module that holds GPLv3 code; see gpl_cores().
    "# GNU General Public License v3.0": False,
}
GPL_TITLE = "# GNU General Public License v3.0"
# How a core states that it is under GPLv3, in the License block of its header.
GPL_CORE_MARK = "// GNU General Public License v3.0"


def fail(msg):
    sys.stderr.write("_rack_notices.py: " + msg + "\n")
    sys.exit(1)


def demote(text):
    """Push a notice file's own headings down two levels, under ours."""
    return re.sub(r"^(#+) ", lambda m: "##" + m.group(1) + " ", text.rstrip(), flags=re.M)


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def firmware_dirs(root):
    """Map each firmware folder name to its path (firmwares/**/<name>/<name>.ino)."""
    dirs = {}
    for dirpath, _dirnames, filenames in os.walk(os.path.join(root, "firmwares")):
        name = os.path.basename(dirpath)
        if name + ".ino" in filenames:
            dirs[name] = dirpath
    return dirs


def is_module(path):
    """A Rack source is a module when it creates a Model."""
    return "createModel<" in read(path)


def gpl_cores(root, src_path):
    """The SynthCore headers under GPLv3 that a Rack source includes."""
    core_dir = os.path.join(root, "firmwares", "shared", "SynthCore", "src")
    found = []
    for name in INCLUDE_RE.findall(read(src_path)):
        core = os.path.join(core_dir, name)
        if os.path.isfile(core) and GPL_CORE_MARK in read(core):
            found.append(name)
    return found


def firmware_sections(root, sources):
    """Return (sections, has_gpl): the firmware notices, and whether a module
    in the build is under GPLv3."""
    dirs = firmware_dirs(root)
    sections = []
    has_gpl = False
    for src in sorted(sources):
        path = os.path.join(root, "rack-plugins", src)
        if not is_module(path):
            continue
        name = os.path.splitext(os.path.basename(src))[0]
        if name not in dirs:
            fail("%s has no firmware folder firmwares/**/%s/" % (src, name))
        lic_path = os.path.join(dirs[name], "LICENSE.md")
        if not os.path.isfile(lic_path):
            fail("%s has no LICENSE.md" % os.path.relpath(dirs[name], root))
        text = read(lic_path)
        title = text.splitlines()[0].strip() if text else ""
        if title not in LICENCE_TITLES:
            fail("%s names a licence this helper does not know: %r"
                 % (os.path.relpath(lic_path, root), title))
        cores = gpl_cores(root, path)
        if cores and title != GPL_TITLE:
            fail("%s includes the GPLv3 core %s, but %s is not a GPLv3 notice"
                 % (src, cores[0], os.path.relpath(lic_path, root)))
        if cores:
            has_gpl = True
        elif not LICENCE_TITLES[title]:
            continue
        if title == "# MIT License" and MIT_PERMISSION not in text:
            fail("%s lacks the full MIT permission notice" % os.path.relpath(lic_path, root))
        rel = os.path.relpath(lic_path, root).replace(os.sep, "/")
        sections.append(("%s (%s)" % (name, title[2:]), "Module `%s`, from `%s`." % (src, rel),
                         demote(text)))
    return sections, has_gpl


def header_notice(path):
    """Return the leading comment block of a source file, without the comment marks."""
    lines = []
    for line in read(path).splitlines():
        if not line.startswith("//"):
            break
        lines.append(line[2:].lstrip(" ") if line.strip() != "//" else "")
    return "\n".join(lines).strip() + "\n"


def head_text(path):
    """The first 60 lines of a file, for a licence test of any comment style."""
    return "\n".join(read(path).splitlines()[:60])


INCLUDE_RE = re.compile(r'^\s*#\s*include\s*[<"]([^>"]+)[>"]', re.M)


def mi_files(root, sources, mi_dir):
    """Return the Mutable Instruments files this build compiles, by library.

    Start from the Rack sources and follow each #include that resolves inside
    a library's src/ folder, so a library file that no source reaches (BRAIDS
    ships some GPLv3 files the plugin does not use) is not scanned."""
    inc_dirs = [os.path.join(mi_dir, lib, "src") for lib in MI_LIBS]
    seen = set()
    todo = []
    for src in sources:
        path = os.path.join(root, "rack-plugins", src)
        if not os.path.isfile(path):
            fail("the source file %s does not exist" % path)
        todo.append((path, False))
    while todo:
        path, in_lib = todo.pop()
        for name in INCLUDE_RE.findall(read(path)):
            dirs = ([os.path.dirname(path)] if in_lib else []) + inc_dirs
            for d in dirs:
                cand = os.path.normpath(os.path.join(d, name))
                if os.path.isfile(cand):
                    if cand not in seen:
                        seen.add(cand)
                        todo.append((cand, True))
                    break
    files = {}
    for lib, d in zip(MI_LIBS, inc_dirs):
        files[lib] = sorted(f for f in seen if f.startswith(os.path.normpath(d) + os.sep))
    return files


def permission_text(block):
    """The MIT permission text of a header: from "Permission is hereby granted"
    to the end of the warranty paragraph. Lines before it (copyright, author)
    and after it (file-specific descriptions) are dropped."""
    lines = block.splitlines()
    start = next(i for i, l in enumerate(lines) if MIT_PERMISSION in l)
    end = len(lines)
    warranty = next((i for i in range(start, len(lines))
                     if lines[i].startswith("THE SOFTWARE IS PROVIDED")), None)
    if warranty is None:
        return None
    for i in range(warranty, len(lines)):
        if not lines[i].strip():
            end = i
            break
    return "\n".join(lines[start:end]).rstrip() + "\n"


def mi_sections(root, sources, mi_dir):
    sections = []
    files = mi_files(root, sources, mi_dir)
    for lib in MI_LIBS:
        lib_dir = os.path.join(mi_dir, lib)
        lic_path = os.path.join(lib_dir, "LICENSE")
        if not os.path.isfile(lic_path):
            fail("the Mutable Instruments library %s has no LICENSE file" % lib_dir)
        lic = read(lic_path)
        if MIT_PERMISSION not in lic:
            fail("%s lacks the MIT permission notice" % lic_path)
        if not files[lib]:
            fail("no source in this build includes a file of %s/src" % lib_dir)
        # The compiled sources carry their own copyright lines and notice. Take
        # every distinct copyright line, and the permission text of the first.
        copyrights, notice = [], None
        for path in files[lib]:
            head = head_text(path)
            if not re.search(r"copyright", head, re.I):
                continue
            if MIT_PERMISSION not in head:
                fail("%s has a copyright line but no MIT permission text; check its "
                     "licence before this build ships it" % path)
            block = header_notice(path)
            text = permission_text(block)
            if text is None:
                fail("%s has MIT permission text but no warranty paragraph" % path)
            if notice is None:
                notice = text
            for line in block.splitlines():
                if re.match(r"Copyright\b", line) and line not in copyrights:
                    copyrights.append(line)
        if notice is None:
            fail("no compiled source in %s/src carries an MIT notice" % lib_dir)
        body = demote(lic) + "\n\n### Notice in the library sources\n\n"
        body += "Copyright lines in the compiled sources:\n\n"
        body += "\n".join("    " + c for c in copyrights)
        body += "\n\nThe permission notice, as the sources state it:\n\n"
        body += "\n".join(("    " + l) if l else "" for l in notice.rstrip().splitlines()) + "\n"
        sections.append(("Mutable Instruments: %s" % lib,
                         "Compiled into `src/mi-libs.cpp`, from the fetched library `%s`." % lib, body))
    return sections


def main(argv):
    mi_dir = None
    args = []
    i = 0
    while i < len(argv):
        if argv[i] == "--mi-lib-dir":
            if i + 1 >= len(argv):
                fail("--mi-lib-dir needs a directory")
            mi_dir = argv[i + 1]
            i += 2
        else:
            args.append(argv[i])
            i += 1
    if len(args) < 3:
        fail("usage: _rack_notices.py <repo_root> <out_dir> [--mi-lib-dir DIR] <source.cpp>...")
    root, out_dir, sources = args[0], args[1], args[2:]

    core_lic = os.path.join(root, "firmwares", "shared", "SynthCore", "LICENSE.md")
    apache = os.path.join(root, "LICENSES", "Apache-2.0.txt")
    gpl = os.path.join(root, "LICENSES", "GPL-3.0.txt")
    for path in [core_lic, apache, gpl] + [os.path.join(root, "rack-plugins", s) for s in sources]:
        if not os.path.isfile(path):
            fail("the file %s does not exist" % path)
    sections = [("Shared cores (SynthCore)",
                 "Every module compiles these cores, from `firmwares/shared/SynthCore/LICENSE.md`.",
                 demote(read(core_lic)))]
    fw_sections, has_gpl = firmware_sections(root, sources)
    sections += fw_sections
    if mi_dir:
        sections += mi_sections(root, sources, mi_dir)

    out = ["# Upstream notices", "",
           "This file is generated by `scripts/_rack_notices.py` when the plugin",
           "package is built. It holds the licence notices of the upstream code in",
           "this build. The licence of the plugin itself is `LICENSE.md` beside this",
           "folder. The full text of the Apache License 2.0 is `LICENSES/Apache-2.0.txt`.",
           "A firmware notice below that names `LICENSES/Apache-2.0.txt` in the repo",
           "root means that same file.", ""]
    if has_gpl:
        out += ["A module in this build is under the GNU General Public License v3.0, so",
                "the package as a whole is distributed under GPLv3. The full text is",
                "`LICENSES/GPL-3.0.txt`. The source of the whole plugin is at the",
                "`sourceUrl` in `plugin.json`.", ""]
    for heading, source, text in sections:
        out += ["---", "", "## " + heading, "", source, "", text.rstrip(), ""]

    os.makedirs(out_dir, exist_ok=True)
    shutil.copyfile(apache, os.path.join(out_dir, "Apache-2.0.txt"))
    gpl_out = os.path.join(out_dir, "GPL-3.0.txt")
    if has_gpl:
        shutil.copyfile(gpl, gpl_out)
    elif os.path.exists(gpl_out):
        # A copy from an earlier build that held a GPLv3 module.
        os.remove(gpl_out)
    with open(os.path.join(out_dir, "UPSTREAM-NOTICES.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(out))
    print("wrote %s/UPSTREAM-NOTICES.md (%d notices%s)"
          % (out_dir, len(sections), ", with Mutable Instruments" if mi_dir else ""))


if __name__ == "__main__":
    main(sys.argv[1:])
