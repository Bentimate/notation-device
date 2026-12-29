#!/usr/bin/env python3
"""Split MS Basic.sf3 into the files that the app loads sound by sound: build/sounds/. Stdlib only.

  index.json  {"size": of the whole file, "tail": where the end of lists.bin goes, "presets": {"bank/program": [file, ...]},
               "files": [[at, length, at, length, ...], ...]: which places of the original each file fills, in order, "head": length of what
               goes in front, "version": for the addresses, so that browsers may keep the files}
  files/lists.bin   everything that isn't a recording: the first bytes of the original, and its end
  files/<n>.bin    recordings, those that the same presets use together
The app puts them back at their old places (web/src/sounds.ts); a recording that isn't there is silent.
"""
import argparse
import collections
import json
import os
import shutil
import struct
import zlib

p = argparse.ArgumentParser()
p.add_argument("--src", default="third_party/musescore/share/sound/MS Basic.sf3")
p.add_argument("--out", default="build/sounds")
a = p.parse_args()
sf = open(a.src, "rb").read()
stamp = "%d %d" % (len(sf), int(os.path.getmtime(__file__)))
if os.path.isfile(a.out + "/stamp") and open(a.out + "/stamp").read() == stamp:
    raise SystemExit

lists = {}
at = 12
while at < len(sf):
    kind, n = struct.unpack_from("<4sI", sf, at)
    if kind == b"LIST":
        sub, end = at + 12, at + 8 + n
        while sub < end:
            name, m = struct.unpack_from("<4sI", sf, sub)
            lists[name] = (sub + 8, m)
            sub += 8 + m + (m & 1)
    at += 8 + n + (n & 1)


def rows(name, fmt):
    start, n = lists[name]
    return [struct.unpack_from(fmt, sf, start + o) for o in range(0, n, struct.calcsize(fmt))]


presets, pbag, pgen = rows(b"phdr", "<20sHHHIII"), rows(b"pbag", "<HH"), rows(b"pgen", "<HH")
insts, ibag, igen, samples = rows(b"inst", "<20sH"), rows(b"ibag", "<HH"), rows(b"igen", "<HH"), rows(b"shdr", "<20sIIIIIBbHH")
INSTRUMENT, SAMPLE = 41, 53            # generators


def values(bags, gens, first, last, kind):
    return {v for b in range(first, last) for g, v in gens[bags[b][0]:bags[b + 1][0]] if g == kind}


users = collections.defaultdict(set)   # of each recording
for i, row in enumerate(presets[:-1]):
    for inst in values(pbag, pgen, row[3], presets[i + 1][3], INSTRUMENT):
        for s in values(ibag, igen, insts[inst][1], insts[inst + 1][1], SAMPLE):
            users[s].add("%d/%d" % (row[2], row[1]))
groups = collections.defaultdict(list)
for s in sorted(users):
    groups[tuple(sorted(users[s]))].append(s)

shutil.rmtree(a.out, ignore_errors=True)
os.makedirs(a.out + "/files")
data, size = lists[b"smpl"]
index = {"size": len(sf), "tail": data + size, "presets": collections.defaultdict(list), "files": []}
for row in presets[:-1]:
    index["presets"]["%d/%d" % (row[2], row[1])]
total = 0
for n, (who, which) in enumerate(sorted(groups.items())):
    places = []
    for start, end in sorted({(data + samples[s][1], data + samples[s][2]) for s in which}):
        if places and places[-2] + places[-1] >= start:
            places[-1] = max(places[-1], end - places[-2])
        else:
            places += [start, end - start]
    body = b"".join(sf[places[i]:places[i] + places[i + 1]] for i in range(0, len(places), 2))
    assert len(body) < 25 * 1024 * 1024
    total += len(body)
    open("%s/files/%d.bin" % (a.out, n), "wb").write(body)
    index["files"].append(places)
    for w in who:
        index["presets"][w].append(n)
open(a.out + "/files/lists.bin", "wb").write(sf[:data] + sf[data + size:])
index["head"] = data
index["version"] = "%08x" % zlib.crc32(sf)
json.dump(index, open(a.out + "/index.json", "w"), separators=(",", ":"))
open(a.out + "/stamp", "w").write(stamp)
print("%d sounds in %d files, %.1f MB" % (len(index["presets"]), len(index["files"]), total / 1e6))
