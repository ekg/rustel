# Bug report: `pi-rustel` is hard to start, and does not document itself to the agent

**Component:** `pi-rustel` (pi extension, `src/index.ts`, `README.md`)
**Version:** 0.1.0, against `rustel` 0.1.13
**Severity:** high for first use (blocks the happy path); medium otherwise
**Type:** DX / documentation / discoverability, not a crash

---

## Summary

An agent that has never seen Rustel can load `pi-rustel` and still not be able to
start a set, because the extension ships a tool surface but no *entry path*: no
example set, no minimal score to copy, no injected primer on the score language,
and a `set` parameter that rejects the one file the CLI's own help tells you to
play. The extension's own README describes an install route that this repo does
not use.

Concretely, in the last ten sessions in `~/livecode` — a directory of ~200
`.tidal` files, one `.rustel` score and one `.strudel` score — the `rustel_*`
tools were called **zero times**. Each session instead explored through bash
(`which rustel`, `rustel --help`, `rustel samples list`) and then did something
else. The tools were visible in the tool list the whole time; they were simply
not usable from a cold start without outside knowledge.

## Reproduction

```sh
cd ~/livecode            # flagship score lives here: 205-sick-beat.rustel
```

```js
rustel_start({ set: "205-sick-beat.rustel" })
```

Result (from `src/core/rustel.ts:188-210`):

```
a set is a folder of .strudel scores; this path is not a folder: /home/erik/livecode/205-sick-beat.rustel
```

This is the *first* thing a new user will try, because:

- `rustel --help` opens with: *"Run `rustel play song.strudel` to hear a score…"*
- the repo's own showcase file `205-sick-beat.rustel` is headed with
  *"the agent started this set with `rustel_start`"* — which is false; that file
  cannot be started by `rustel_start` at all, and `.rustel` is not even the scene
  extension (`SCENE_EXTENSION = "strudel"`).

There is no shipped set folder to imitate. The only sets that exist anywhere are
ones the test suite synthesizes at runtime (`test/integration.test.ts`).

## Issues found

### 1. `set` accepts only a folder, but the CLI and the docs both start from a file

`firstScoreOfSet()` requires a directory and picks the alphabetically-first
`.strudel` inside it. A single-score user has no documented way in, and the error
only appears after the tool call. `rustel play <file>` — the CLI's own primary
instruction, and the form used in the header of `205-sick-beat.rustel` — is not
expressible through the tool.

**Ask:** accept a file path and play it (synthesize a one-scene set folder, or pass
it straight to the CLI's watch target). Until then, say so in the `set`
description: *"a folder; not a single score file."*

### 2. The extension injects no documentation at session start

`src/index.ts:366-371` is the whole of `session_start`:

```ts
pi.on("session_start", (_event, ctx) => {
  uiNotify = ctx.hasUI ? (message) => ctx.ui.notify(message, "info") : null;
});
```

Nothing tells the agent: that these tools are loaded, where sets live, what a
scene/save is, that a score cannot read the filesystem, that sample banks need a
grant, or — most useful of all — that the CLI documents its own language via
`rustel doc <name>`, `rustel reference`, and `rustel --help`. The full
auto-documentation facility exists in the binary and is never surfaced by the
extension.

What the agent *does* get is five `promptGuidelines` sentences, and they are all
hygiene, not usage:

| tool | the entire guidance |
| --- | --- |
| `rustel_start` | "Use rustel_start to play a Rustel set folder, then rustel_update…; do not spawn rustel through bash" |
| `rustel_update` | "Use… the complete new score source; a broken score is refused…" |
| `rustel_stop` | "Use rustel_stop when the set should end…" |
| `rustel_status` | "Use rustel_status to check the set instead of polling" |
| `rustel_samples` | "Use rustel_samples after adding a sample pack" |

None of it says what a valid score looks like, nor points at anything that does.

**Ask:** inject a short crib (`before_agent_start` or the `session_start` context)
with (a) a 6–10 line minimal playable score, (b) `rustel doc` / `rustel reference`
as the lookup path, (c) one line on set = folder of scenes, (d) one line on
samples needing `sampleRoots`/`prebake`. Ten lines of injected context would have
replaced three of my exploration turns.

### 3. Vocabulary is used before it is defined

`rustel_start`'s description and parameter text assume: *set*, *scene*,
*opening score*, *sounding*, *save index*, *prebake*, *bank*, *grant*. `set` is
described as *"its .strudel files are the set's scenes and the first one is
played"* — which answers "what is a scene" with the word "scene". A reader cannot
tell whether a scene is a song, a snapshot, a version, or a channel.

**Ask:** one gloss wherever the word first appears: "a **set** is a folder of
songs; each `.strudel` file is one **scene** (a complete score); each save of the
watched scene is a **save index**."

### 4. Two contradictory install routes, and the real one is undocumented

`README.md` "Install" says: copy/link into `~/.pi/agent/extensions/`, or a
project's `.pi/extensions/`, or `pi -e pi-rustel/src/index.ts`. The actual install
in this checkout is neither — `.pi/settings.json` at the project root:

```json
{ "packages": ["../../rustel/pi-rustel"] }
```

A relative path that only resolves from `~/livecode`, silently absent when a
session starts in any other directory (and absent from `~/.pi/agent/settings.json`
entirely, so `~/rustel` work has no rustel tools). Nothing in the README documents
`packages` entries as the install mechanism, and nothing anywhere lets the agent
verify it is loaded — `rustel_status` on a fresh session says only *"no set was
ever started in this session"*, with no hint that the extension loaded correctly
or where sets would live.

Also: the README's first line links `../README.md` (the engine). Copied into
`~/.pi/agent/extensions/` — the route the same README recommends — that link
dangles, so the "learn the language" handoff breaks exactly when it is most needed.

**Ask:** document the `packages`/`settings.json` route as the supported one, make
relative paths either absolute or documented as cwd-bound, and have the idle
`rustel_status`/`session_start` text name where sets are expected and that
`rustel doc` is the reference.

### 5. No preflight, so every first-use mistake costs a round trip

The binary offers `rustel check` and `rustel validate`; the tool surface offers no
lint-only path. First-run failures are discovered one at a time, each as a failed
tool result: binary not on `PATH`, path is a file not a folder, folder holds no
`.strudel`, no audio device, sample folder not granted, pack over the 2047-file
ceiling.

**Ask:** a `rustel_check` (or `validate: true` on `rustel_update`) that lints a
score without touching the sounding one, and a `describeSamples`-style report of
what is missing when a start fails.

## What "done" looks like

An agent starting cold in an empty directory should be able to:

1. see, from the tool list alone, that a set is a folder of `.strudel` scenes;
2. copy a working 6-line score from the extension (shipped example or injected
   crib), start it with `--output silent` if there is no audio device;
3. ask the CLI about any name it does not know via `rustel doc`;
4. lint before overwriting the set that is currently playing.
