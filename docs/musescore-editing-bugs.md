# MuseScore editing bugs we hit, and what we do about them

Found by the replay tests (`scripts/replay-check.sh`) on MuseScore 4.7.5, December 2026.

## 1. A bar left with a gap after a refused edit (cause found and fixed, 28 Dec 2026)
- **Seen:** `replay-check.mjs test.mscz --edits 300 --seed 24`: a gap in a bar, for everyone replaying the log. To see it by hand (before the
  fix): a quintuplet at the start of a bar, then a 2/1 note from the start of the bar before.
- **Why it was refused:** the part of a long note that lies in a tuplet can need two tied notes. MuseScore's `setNoteRest` put only the
  first into the tuplet, so the second ran over its end. Patch `0013-long-note-into-tuplet.patch`: the note is written now.
- **Why the rollback wasn't exact:** our `refill()` runs before the guard that looks for broken bars. In an overfull bar MuseScore's
  `checkMeasure()` writes a rest over the one that is there, without removing it in the undo stack, so taking it back left nothing.
  `refill()` now leaves overfull bars alone (`overfull()`), and the guard refuses the edit as before.
- **The same from pasting:** MuseScore checks that a range isn't pasted into the middle of a tuplet, but only where the range starts. A voice
  whose first note comes later could start inside one. `pasteRange()` now checks each voice before anything changes (`insideTuplet()`).
- **Safety net:** `applyCommand` still answers `"dirty":true` when it had to roll something back, and `Client.rebuild()` in
  `web/src/sync.ts` loads the last snapshot and replays. `fuzz-check.mjs` fails when a rollback isn't exact.

## 2. Crash when closing or reloading a score (fixed by a patch)
- **Seen:** same test, seed 25: a crash in `RemoveElement::cleanup` under `~MasterScore`.
- **Cause:** deleting the last note of a tuplet records the tuplet as removed (`RemoveElement`'s constructor), then
  `deleteItem` reuses it for the replacement rest. A later removal records it again, and the undo stack
  deleted it twice.
- **Fix:** `patches/musescore/0006-tuplet-removed-twice.patch`: the undo stack no longer deletes removed tuplets.
  They stay children of their measure, so they are freed with the score.

## 3. Ties lost after save and reopen (fixed in our code)
- **Seen:** a score of 19 pages, `--edits 60 --seed 53`, after a `setDuration` to 5/4 on a tied note.
- **Cause:** lengthening a tied note gives it a new tie, but the far note keeps the old one. The two ends
  disagree and the reader drops the tie.
- **Fix:** `fixTies()` in `engine/src/edit.cpp` detaches, after each edit, ties that their two notes don't agree on.

## 4. Two windows of one score drift apart (fixed; found by the user on 27 Dec 2026)
The drift check stopped the first window ("Not connected") on a score with a hand-adjusted hairpin over a system break.
Our three test scores have nothing like it, so **test with many real scores**. Causes, each a place where MuseScore's
result depends on what was laid out or undone before:
- **Pieces of lines** (one per system) got random ids and came back in the wrong order: patch 0007. A piece may also
  stay behind after the breaks are back, so `contentXml()` leaves pieces out (`withoutLinePieces`). When dragging lines
  becomes a command (M7), they must count again.
- **Hand-adjusted beams** are deleted by layout, outside the undo stack: `handSetBeams()`/`restoreBeams()`.
- **A chord's list of starting slurs** is right after loading but not after a slur was reattached, so deleting the
  note deleted the slur in one copy only: `refreshStartingSpanners()`.
- **Two equal articulations** on a chord swap places at each reload: sorted in `contentXml()`.

Safety net: when copies differ, every window loads the snapshot and log again and goes on (`LiveScore.resync()`); only
if they differ again at the same edit does it stop. If more such cases turn up, stop relying on undo altogether: a
second engine that only ever applies numbered edits, to compare with and to take snapshots from.

## 5. Editing notes that are there: voices and lyrics (fixed in our code, M5 step 2)
- **Hidden rests in voices 2-4.** MuseScore fills gaps there with hidden rests, hides them on only one of two linked
  staves, and doesn't save them; the reader fills again, split in another way. `refill()` empties and fills the bars a
  command changed with the reader's own `checkMeasure()`.
- **Staves move apart with every layout.** After a voice change on a note with a hyphen or line behind its syllable, the
  old line stays in the score, unseen, and pushes the staves. `dropLyricLines()` removes such lines. A line must
  first be taken off its system (`eraseSpannerSegments`) and off the chords at both ends, or layout crashes.
- **Crash when a bar is deleted that a syllable's line reaches into:** `freeLyricLines()`.
- **Held syllables** are shortened by layout, outside the undo stack: `fixMelismas()` does it inside the command, only
  for syllables that command broke.
- **Changing voice** skips verses or reorders them (`setVoice()` moves lyrics itself) and leaves the slur
  in the old voice (`fixSlurs()`).
- **Undo takes a hyphen away.** Undoing flags syllables whose line may be wrong, and the layout in `Score::undoRedo()`
  then rewrites the syllable outside the undo stack. `undoLast()` does the same steps, but drops those lines in between.
- **Ties that undo loses:** a tie over an inserted bar, or from a lengthened note into another voice. `insertBars()` and
  `setDuration()` cut them first.
- **Pasting voice 2 to 4 over a bar line**, where only a later bar already has that voice, overwrote its notes outside the
  undo stack (on desktop too, by the code): patch `0008-paste-voice-into-later-bar.patch`.
- **Pasting over part of a tied chain** replaced ties outside the undo stack: `pasteRange()` cuts those ties first.
- **Dynamics and texts at one spot** came back in another order after an undo, and side effects are numbered in file order:
  `restoreTextOrder()`.
- **Inserting a bar** gave syllables wrong lengths through their lines: `insertBar()` drops all these lines first.
- **Signs that layout makes again and again**, e.g. the natural at a tied f next to an f sharp, get a random id each
  time: ids of accidentals are left out of `contentXml()`. Commands must never name an accidental by its id.
- **`<ticks>` in a line** is written only when nothing is found at its end: left out of `contentXml()`.

## 6. Freeze from memory freed twice (our own bug, fixed)
- **The same with slurs** (fixed 29 Dec 2026; `replay-check.mjs`, seed 201, crashed in `SlurTieLayout::computeUp`): a chord lists the slurs at it. One that
  was out of the score kept a slur that was undone and freed meanwhile; the next undo brought the chord back, and layout read the slur.
  `refreshStartingSpanners()` ran before commands only; now also in `undoLast()`, before layout, and for the slurs that end at a chord.
- **Seen:** `fuzz-check.mjs` on a 12-bar cut of a real score, seed 20: the engine hung in `BeamLayout::layout1` after an
  undo, about 50 edits in. The beam code was not at fault.
- **Cause:** a lyric line keeps pointers to the chords at its ends. After an undo, the undone command's chords are freed,
  but a line could still point at one. `dropLyricLines()` later unlinked the line from that freed chord, which freed a
  block twice. The allocator then handed out one block to two owners, and unrelated code looped forever.
- **Fix:** `dropLyricLines()` runs after every note command and every undo, while the old chords still exist, and drops
  any line whose start or end is no longer in the score.
- **Finding it:** `scripts/heap-check.sh "<seeds>" <seconds> <scores>` watches every malloc and free, and names the code
  that frees wrongly.

## 7. Held syllables vanish after an edit (fixed in our code)
- **Seen:** `lyrics-check.mjs`: a syllable just held with `_`, or one on a triplet, lost its line, and undo didn't bring it back.
- **Cause:** layout (`removeInvalidSegments()`) sets a hold shorter than its note's written length to zero, outside the
  undo stack, when the syllable is marked as changed and has a line.
- **Fix:** after every edit, `applyCommand` drops the lines of marked syllables too (`LyricLines::StaleOrFlagged`), so
  layout makes them afresh from the stored length. Also, a hyphen line whose next syllable is gone counts as stale.

## 8. Slurs and lines in another order, or written twice (fixed)
- **Order:** lines that start at the same tick are kept in the order they were added, which is another one after an undo or
  after opening the file. `sortLines()` puts them in one fixed order on load, after every command and undo, and before writing.
- **Twice:** a hairpin that ends with the score leaves a TimeTick segment there, outside the undo stack. From then on every line that
  ends there (a volta, say) was written twice: patch `0010-lines-at-score-end-twice.patch`.

- **Not at all:** when the last segment is switched off (a courtesy signature whose bars were deleted), the end of such a line wasn't
  written, and the line was lost on opening. Same patch.

## 9. Key, time and repeat signs (fixed in our code; found by the random tests)
- **Undo leaves traces:** whether a key signature or bar line was made by layout, the type and length of a bar line, the stroke of a
  grace note, the order of signs in a bar, and whether a key signature's segment is switched on. `Session::looks()` keeps
  these before a palette command and `restoreLooks()` puts them back.
- **A key signature that isn't saved:** it can go into a segment left from when its bar began a system, switched off: `setKey` switches it on.
- **After a new time signature:** ties of split notes are marked `generated`, so a later undo loses them; endings can start or stop inside a
  bar; the table of time signatures can keep the old one, so that rests are split otherwise than after opening. `setTime` puts all three right.
- **A tuplet in the way:** MuseScore halves a tuplet that crosses a new bar line exactly in its middle, and refuses all others ("cannot split
  tuplet", also on desktop). Halving one whose last note crosses leaves a broken bar, which our guard refuses. A refusal isn't taken back
  completely although the undo stack is empty, so `setTime` answers `dirty` then. The engine's reason names the bar and part (`tupletsAcross`; in the console), the pill says
  "Cannot split tuplet" as on desktop.
  Halves that don't fill their tuplet exactly pass MuseScore's own check, but the saved score can't be opened: `oddTuplets` refuses them.
  A half remembers in memory only (`generated`) that it is one, so desktop joins them again at the next time signature, but not once the score was
  saved and opened. So `timeProblem` turns down everything that would split a tuplet, also in the middle; the command itself still
  does it for logs from before `commands-18`.
  **Rare:** that check looks at the score before the time signature is sent, and somebody else's new tuplet can get its number first. So the
  command checks again when it has its own number (`whole`, in every one since `commands-18`): it is refused for everybody, and its maker is told.
  A time signature is sent before it is tried, so the worker asks `timeProblem` first: refused ones would stay in the log, and everybody
  who opens the score would try them again.
- **A link to nothing:** a bar line made anew under a multimeasure rest was written with a link to an invalid id:
  patch `0011-no-link-to-unsaved-bar.patch`.
- **Grace notes' marks removed twice:** deleting a range went through a grace note and its articulations in one set ordered by address. With the
  grace note first, its articulations were removed twice, came back twice with undo, and closing the score crashed. Patch `0014`.
- **Cross noteheads:** choosing one marks the note as dead (not on drum staves), and so does opening a file, but `Note::setNval`, through which
  every new note gets its head, didn't: a grace note or tied note that copied the head changed when the score was opened. Patch `0012`.
- **A dynamic with a font of its own** kept that font when it was changed, and was read back differently: `setDynamic` replaces it.

## Slow "connecting" after a refresh (28 Dec 2026)
- **Issue:** opening one score took about a minute: 68 s to replay 37 edits (on a busy machine).
- **Cause:** whoever opens a score loads the last saved copy and replays every edit since. Time signatures were sent to the server before
  being tried, so refused ones (3/4 with a triplet in the way, clicked many times) were in the log, and every load tried each again and rebuilt
  the score after it. Undone time signatures were slow to replay too.
- **Fix:** the worker asks `timeProblem` before sending; `Client` remembers what a saved copy refused (`Base.refused` in `web/src/sync.ts`);
  the server gets a new copy once the edits since the last one took 1.5 s (`SNAPSHOT_MS` in `web/src/live.ts`), not only after 25 edits.
  The same replay then took 29 s. Refused ones already in a log stay there.
- **Found on the way, fixed too:** people could end up with different scores after a time signature (the score in memory isn't the same as the
  one opened from its file), and some halved tuplets made a file that can't be opened. See the two notes above. Reopening the score
  around bar commands makes each 1-2 s slower on that score.
- **Tests:** section 5 of `engine/test/undo-check.mjs` (fails with the old sync code), the end of `symbols-check.mjs`.

## Smaller ones
- Not looked into yet: on a few pages of a long score, some short lines start at another point in one browser than in
  a freshly laid out copy, after edits. The music is identical. A test that aims at notes must call `relayout()` on its
  own engine first, as browsers do when idle: page breaks can fall elsewhere than after edits alone.
- **Hairpin and text swapped places in the file after a reload** (fixed 29 Dec 2026, patch `0018`). At one tick there can be a ChordRest and a
  TimeTick segment. A text goes to the ChordRest one if that exists when it is put there, which differs between editing and reading (staves are
  read one by one). The writer goes segment by segment, so a hairpin's end, written at the TimeTick one, came before or after the text.
  Now the writer puts the texts of both segments first. The order of several texts at one spot was never seen to differ.
- **A slur to a deleted rest was lost on opening** (fixed 29 Dec 2026): a rest deleted in voices 2 to 4 stays in the score as a gap, which isn't
  saved. `fixSlurs()` took it for a real end. Now a gap counts as nothing there, so the slur goes in the same edit and undo brings back both.
- **Crash after undoing notes near a jump** (fixed 29 Dec 2026, patch `0019`): a tie before a repeat, To Coda etc. keeps bare pointers to the notes it
  could go on to (`TieJumpPoint`). Undo frees the undone notes, so the next paste read freed memory. A deleted note now leaves these lists.
  Seen with `replay-check.mjs /scores/test.mscz --edits 50 --seed 53`.
- **A command ended in the middle of another** (fixed 29 Dec 2026, patch `0021`): MuseScore takes away ties and slurs over a jump that is gone
  (`undoRemoveStaleTieJumpPoints`) in commands of its own. Pasting calls it, which ended our command: the rest of the paste wasn't in the undo stack, was
  reported as "no change", and got random ids. Now it becomes part of the running command. It also ran only on opening a file and on playing, so a
  score that was edited kept ties that an opened one had lost; `applyCommand` now runs it after every edit.
- **What layout decides must not decide an edit** (fixed 29 Dec 2026, both found with one engine in the continuous view): MuseScore draws a double bar
  line by itself before a key change at the end of a line, so `setBarLine` double was "no change" for some and an edit for others. Now it starts from the
  plain one. And a tied note shows its accidental again at the start of a line; that sign got a counted id, which shifted the ids behind
  it. Since `ids: 4` its id comes from its note.
- **A brace over no staves** (fixed 29 Dec 2026, patch `0020`): removing a piano left one on the staff below, which widened the system and stopped
  `setBracketsAndBarlines()` from updating the other brackets.
- **Texts of several staves at one spot** are in any order in memory, and by staff in an opened file. That counts once staves change:
  `textsByStaff()` sorts them before and after `setInstruments`.
- A fermata is read back behind the texts at its note, wherever it was written: `fermatasLast()` puts it there after every
  command, so that a saved and opened copy doesn't differ.
- `insertBar`/`deleteBar` don't undo exactly: clients apply them only once the server has numbered them.
- **The score in memory isn't the same as the same score opened from its file:** after 5/4 had halved a triplet, 3/4 was refused for those who
  had the score open and accepted for those who had just opened it, and new bars got other ids, though both had the same file and hash. So
  `Client.reopen()` in `web/src/sync.ts` saves and opens the score before and after `setTime` (since `commands-17`). Until 29 Dec 2026 it did
  so for added and deleted bars and for pastes that add bars too. Then the three causes below were fixed, and 2,600 (added), 2,500 (deleted)
  and 2,400 (pasted) comparisons in a row showed no difference.
  Found and fixed at their cause since then (`reopen-check.mjs`; none needed an added bar to go wrong): a chosen bar line before a repeat sign
  wasn't saved (patch `0016`); a changed dynamic kept the loudness of the old one once the score was opened (`setDynamic`); a key signature
  wasn't linked to its part if layout had left one there (patch `0015`).
  Desktop has one copy of the score and never needs this.
- Bar commands can leave slurs loose or misplaced: `fixSlurs()` in `engine/src/edit.cpp`.
- Ids of undone elements stay registered, so a reapplied edit would get other ids: `undoLast()` unregisters them.
- The same length may be written `6/4` or `3/2`: `contentXml()` reduces fractions before comparing.
