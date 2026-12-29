#!/usr/bin/env python3
"""Usage: scripts/signs-score.py <in.mscz> <out.mscz>. A copy with signs that the test scores don't have, for signs-check.mjs and fuzz-check.mjs."""
import re
import sys
import zipfile

AT_NOTE = [
    '<Fermata><subtype>fermataAbove</subtype></Fermata>', '<Breath><symbol>breathMarkComma</symbol></Breath>', '<Sticking><text>R</text></Sticking>',
    '<PlayTechAnnotation><playTechType>pizzicato</playTechType><text>pizz.</text></PlayTechAnnotation>',
    '<Harmony><harmonyInfo><name>m7</name><root>14</root></harmonyInfo></Harmony>', '<Dynamic><subtype>mf</subtype></Dynamic>',
    '<Tempo><tempo>2</tempo><text>Allegro</text></Tempo>',
]
IN_CHORD = [
    '<Arpeggio><subtype>0</subtype></Arpeggio>', '<ChordLine><subtype>fall</subtype></ChordLine>', '<TremoloSingleChord><subtype>r8</subtype></TremoloSingleChord>',
    '<Articulation><subtype>articStaccatoAbove</subtype></Articulation><Articulation><subtype>articAccentAbove</subtype></Articulation>',
    '<Ornament><subtype>ornamentTurn</subtype></Ornament>',
]
LINES = {
    'Ottava': '<subtype>8va</subtype>', 'Pedal': '', 'Trill': '<subtype>trill</subtype>', 'Vibrato': '<subtype>guitarVibrato</subtype>', 'TextLine': '',
    'GradualTempoChange': '<tempoChangeType>ritardando</tempoChangeType>', 'LetRing': '', 'PalmMute': '', 'HairPin': '<subtype>0</subtype>',
}


def main(src, out):
    with zipfile.ZipFile(src) as z, zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as o:
        for name in z.namelist():
            data = z.read(name)
            if name.endswith('.mscx') and 'Excerpts' not in name:
                data = add(data.decode()).encode()
            o.writestr(name, data)


def add(x):
    start = x.index('<Staff id="1">', x.index('</Part>'))
    end = x.index('</Staff>', start)
    bars = re.split(r'(?=<Measure)', x[start:end])
    first = next(i for i, b in enumerate(bars[1:-1], 1) if '<Chord>' in b and '<voice>' in b)
    notes = 0
    for k, kind in enumerate(LINES):         # each over one bar
        i = first + k % 3
        bars[i] = bars[i].replace('<voice>', f'<voice><Spanner type="{kind}"><{kind}>{LINES[kind]}</{kind}><next><location><measures>1</measures></location></next></Spanner>', 1)
        bars[i + 1] = bars[i + 1].replace('<voice>', f'<voice><Spanner type="{kind}"><prev><location><measures>-1</measures></location></prev></Spanner>', 1)

    def chord(m):
        nonlocal notes
        notes += 1
        at = AT_NOTE[(notes - 1) % len(AT_NOTE)] if notes <= 2 * len(AT_NOTE) else ''
        inside = IN_CHORD[(notes - 1) % len(IN_CHORD)] if notes <= 2 * len(IN_CHORD) else ''
        return f'{at}{m[1]}{inside}<Note>'
    body = ''.join(bars)
    return x[:start] + re.sub(r'(<Chord>(?:(?!<Note>|<Arpeggio>|<acciaccatura|<Articulation>|<Tremolo|</Chord>).)*?)<Note>', chord, body, flags=re.S) + x[end:]


main(*sys.argv[1:])
