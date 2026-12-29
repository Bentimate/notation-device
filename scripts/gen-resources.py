#!/usr/bin/env python3
"""Copy MuseScore Qt resources (.qrc entries) to a plain directory tree.

Qt resource path ":/x/y" is mapped to "<out>/x/y". Run from the repo root, or
pass --src/--out. Stdlib only.
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tarfile
import urllib.request
import xml.etree.ElementTree as ET

# Group -> resources. Each entry is either:
#   a .qrc file path (relative to the MuseScore checkout), or
#   a tuple (prefix, base_dir, [files]) for resources registered in CMake
#   with qt_add_resources(...) instead of a .qrc file.
FONT_QRCS = [
    "src/engraving/data/fonts/fonts_Smufl.qrc",      # fonts/smufl/*.json (SMuFL metadata)
    "src/engraving/data/fonts/fonts_Bravura.qrc",
    "src/engraving/data/fonts/fonts_Campania.qrc",
    "src/engraving/data/fonts/fonts_Edwin.qrc",
    "src/engraving/data/fonts/fonts_FreeSans.qrc",
    "src/engraving/data/fonts/fonts_FreeSerif.qrc",
    "src/engraving/data/fonts/fonts_Gootville.qrc",
    "src/engraving/data/fonts/fonts_Leland.qrc",
    "src/engraving/data/fonts/fonts_MScore.qrc",
    "src/engraving/data/fonts/fonts_MuseJazz.qrc",
    "src/engraving/data/fonts/fonts_Petaluma.qrc",
    "src/engraving/data/fonts/fonts_FinaleMaestro.qrc",
    "src/engraving/data/fonts/fonts_FinaleBroadway.qrc",
    "src/engraving/data/fonts/fonts_Tabulature.qrc",
]

MPE_DIR = "src/framework/mpe"
MPE_FILES = [
    "resources/general_keyboard_articulations_profile.json",
    "resources/general_strings_articulations_profile.json",
    "resources/general_winds_articulations_profile.json",
    "resources/general_percussion_articulations_profile.json",
    "resources/general_voice_articulations_profile.json",
]

GROUPS = {
    "fonts": FONT_QRCS,
    "engraving": ["src/engraving/engraving.qrc"],
    # Registered in src/framework/mpe/CMakeLists.txt (qt_add_resources, PREFIX /mpe), not a .qrc.
    "mpe": [("/mpe", MPE_DIR, MPE_FILES)],
    "extra-fonts": [],   # not a .qrc group: see extra_fonts()
}


# Group "extra-fonts": metric-compatible free substitutes for Windows fonts that scores commonly
# name (Times New Roman, Arial, Courier New). Liberation Fonts 2.1.5, SIL OFL 1.1. Downloaded from a
# pinned release and verified; the adapter registers them under the Microsoft family names.
LIBERATION_URL = "https://github.com/liberationfonts/liberation-fonts/files/7261482/liberation-fonts-ttf-2.1.5.tar.gz"
LIBERATION_SHA256 = "7191c669bf38899f73a2094ed00f7b800553364f90e2637010a69c0e268f25d0"
LIBERATION_FILES = ["LiberationSerif-%s.ttf" % v for v in ("Regular", "Bold", "Italic", "BoldItalic")] + \
    ["LiberationSans-%s.ttf" % v for v in ("Regular", "Bold", "Italic", "BoldItalic")] + \
    ["LiberationMono-%s.ttf" % v for v in ("Regular", "Bold", "Italic", "BoldItalic")] + ["LICENSE"]


def extra_fonts(out_dir, cache_dir="build/cache"):
    """Fetch Liberation (pinned sha256), copy the TTFs + LICENSE to <out>/fonts/liberation/."""
    dest = os.path.join(out_dir, "fonts", "liberation")
    if all(os.path.isfile(os.path.join(dest, f)) for f in LIBERATION_FILES):
        return len(LIBERATION_FILES), 0
    os.makedirs(cache_dir, exist_ok=True)
    tgz = os.path.join(cache_dir, "liberation-fonts-ttf-2.1.5.tar.gz")
    if not os.path.isfile(tgz):
        urllib.request.urlretrieve(LIBERATION_URL, tgz)
    digest = hashlib.sha256(open(tgz, "rb").read()).hexdigest()
    if digest != LIBERATION_SHA256:
        os.remove(tgz)
        sys.exit("error: sha256 mismatch for %s: %s" % (LIBERATION_URL, digest))
    os.makedirs(dest, exist_ok=True)
    with tarfile.open(tgz) as tf:
        for m in tf.getmembers():
            name = os.path.basename(m.name)
            if m.isfile() and name in LIBERATION_FILES:
                with open(os.path.join(dest, name), "wb") as fh:
                    fh.write(tf.extractfile(m).read())
    return len(LIBERATION_FILES), len(LIBERATION_FILES)


# Chrome's font sanitizer (OTS) rejects BravuraText.otf: its (platform 1, encoding 0) Mac Roman
# cmap subtable (format 6) fails to parse, and Chrome then refuses the whole font. Dropping that
# one subtable keeps every outline, advance and Unicode mapping, so the engine (FreeType, Unicode
# cmap) measures with the same bytes the browser draws with. Needs fontTools (optional; in the
# Docker image: scripts/docker.sh python3 scripts/gen-resources.py). Verified by web/test/font-check.mjs.
WEB_FONT_FIXES = ["fonts/bravura/BravuraText.otf"]


def fix_web_fonts(out_dir):
    try:
        from fontTools.ttLib import TTFont
    except ImportError:
        print("warning: fontTools not installed; %s stay unpatched (Chrome rejects them). "
              "Run this script via scripts/docker.sh." % ", ".join(WEB_FONT_FIXES), file=sys.stderr)
        return 0
    n = 0
    for rel in WEB_FONT_FIXES:
        path = os.path.join(out_dir, rel)
        if not os.path.isfile(path):
            continue
        f = TTFont(path)
        keep = [t for t in f["cmap"].tables if (t.platformID, t.platEncID) != (1, 0)]
        if len(keep) == len(f["cmap"].tables):
            continue
        f["cmap"].tables = keep
        f.save(path)
        n += 1
    return n


def norm_res(path):
    """Normalise a Qt resource name to a relative, slash-separated path (no leading slash)."""
    parts = []
    for p in path.replace("\\", "/").split("/"):
        if p in ("", "."):
            continue
        if p == "..":
            if parts:
                parts.pop()
            continue
        parts.append(p)
    return "/".join(parts)


def parse_qrc(src_root, qrc_rel):
    """Return list of (resource_path, source_abs_path) for one .qrc file."""
    qrc_abs = os.path.join(src_root, qrc_rel)
    if not os.path.isfile(qrc_abs):
        sys.exit("error: qrc file not found: %s" % qrc_abs)
    qrc_dir = os.path.dirname(qrc_abs)
    root = ET.parse(qrc_abs).getroot()
    out = []
    for qres in root.iter("qresource"):
        prefix = qres.get("prefix", "/")
        for f in qres.iter("file"):
            text = (f.text or "").strip()
            alias = f.get("alias")
            name = alias if alias else text
            res_path = norm_res(prefix + "/" + name)
            out.append((res_path, os.path.normpath(os.path.join(qrc_dir, text))))
    return out


def cmake_entries(src_root, prefix, base_dir, files):
    out = []
    for rel in files:
        res_path = norm_res(prefix + "/" + rel)
        out.append((res_path, os.path.normpath(os.path.join(src_root, base_dir, rel))))
    return out


def collect(src_root, group_names):
    """Return {group: [(res_path, src_abs), ...]} and the dest->src mapping check."""
    result = {}
    dest_owner = {}
    for g in group_names:
        items = []
        for entry in GROUPS[g]:
            if isinstance(entry, tuple):
                items += cmake_entries(src_root, *entry)
            else:
                items += parse_qrc(src_root, entry)
        seen = set()
        uniq = []
        for res_path, src in items:
            if res_path in seen:
                continue
            seen.add(res_path)
            if res_path in dest_owner and dest_owner[res_path] != src:
                sys.exit("error: resource %s maps to two sources: %s and %s"
                         % (res_path, dest_owner[res_path], src))
            dest_owner[res_path] = src
            uniq.append((res_path, src))
        result[g] = uniq
    return result


def check_sources(plan):
    missing = []
    for g, items in plan.items():
        for res_path, src in items:
            if not os.path.isfile(src):
                missing.append((g, res_path, src))
    if missing:
        print("error: %d listed source file(s) are missing:" % len(missing), file=sys.stderr)
        for g, res_path, src in missing:
            print("  [%s] :/%s  <-  %s" % (g, res_path, src), file=sys.stderr)
        sys.exit(1)


def needs_copy(src, dst):
    if not os.path.exists(dst):
        return True
    s, d = os.stat(src), os.stat(dst)
    return not (d.st_size == s.st_size and d.st_mtime >= s.st_mtime)


def walk_manifest(out_dir):
    entries = []
    for dirpath, _, filenames in os.walk(out_dir):
        for name in filenames:
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, out_dir).replace(os.sep, "/")
            if rel == "manifest.json":
                continue
            entries.append({"path": rel, "size": os.path.getsize(full)})
    entries.sort(key=lambda e: e["path"])
    return entries


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", default="third_party/musescore", help="MuseScore checkout (default: %(default)s)")
    ap.add_argument("--out", default="build/res", help="output directory (default: %(default)s)")
    ap.add_argument("--group", action="append", choices=sorted(GROUPS),
                    help="group to copy; repeatable (default: all)")
    ap.add_argument("--list", action="store_true", help="print what would be copied, copy nothing")
    args = ap.parse_args()

    groups = args.group or list(GROUPS)
    plan_groups = [g for g in groups if g != "extra-fonts"]
    plan = collect(args.src, plan_groups)
    check_sources(plan)

    if args.list:
        for g in plan_groups:
            for res_path, src in plan[g]:
                dst = os.path.join(args.out, res_path)
                status = "copy" if needs_copy(src, dst) else "up-to-date"
                print("[%s] %s  <-  %s  (%s)" % (g, res_path, src, status))
        return

    os.makedirs(args.out, exist_ok=True)
    summary = {}
    if "extra-fonts" in groups:
        n, c = extra_fonts(args.out)
        summary["extra-fonts"] = (n, sum(os.path.getsize(os.path.join(args.out, "fonts", "liberation", f))
                                         for f in LIBERATION_FILES), c)
    for g in plan_groups:
        count = size = copied = 0
        for res_path, src in plan[g]:
            dst = os.path.join(args.out, res_path)
            count += 1
            size += os.path.getsize(src)
            if needs_copy(src, dst):
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copy2(src, dst)  # copy2 keeps the source mtime, so re-runs skip it
                copied += 1
        summary[g] = (count, size, copied)

    fixed = fix_web_fonts(args.out)
    if fixed:
        print("patched %d font(s) for Chrome (dropped Mac Roman cmap)" % fixed)

    manifest = walk_manifest(args.out)
    with open(os.path.join(args.out, "manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=1)
        fh.write("\n")

    total_files = total_bytes = 0
    for g in groups:
        count, size, copied = summary[g]
        total_files += count
        total_bytes += size
        print("group %-10s %4d files  %8.2f MB  (copied %d)" % (g, count, size / 1e6, copied))
    print("total: %d files, %.2f MB; manifest: %d entries at %s"
          % (total_files, total_bytes / 1e6, len(manifest), os.path.join(args.out, "manifest.json")))


if __name__ == "__main__":
    main()
