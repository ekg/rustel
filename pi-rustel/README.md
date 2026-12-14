# pi-rustel

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that
gives agents tools to live-code [Rustel](../README.md): play a set, rewrite
the sounding score, and hear what the engine did with each save.

The extension spawns `rustel play <first score of the set> --watch
--score-events --no-save-session` and parses the child's stderr. The
`--watch` flag makes every save of the score file reload without restarting
the audio stream; the engine's lint gate installs a good save and refuses a
broken one, in which case the last good score keeps playing.

## Install

Copy or link this folder into `~/.pi/agent/extensions/` (or a project's
`.pi/extensions/`), or point pi at the entry for a quick test:

```sh
pi -e pi-rustel/src/index.ts
```

The `rustel` binary must be on `PATH`, or pass `binary` to `rustel_start`
(for example `~/.cargo/bin/rustel`). The extension has no npm dependencies.

## Tools

| Tool | What it does |
| --- | --- |
| `rustel_start` | Play a set. A **set** is a folder of songs; each `.strudel` file is one **scene** (a complete score), in the order the studio opens them, and the first one is played and watched. A single `.strudel`/`.rustel` score file also starts, as a one-scene set. Each save of the watched scene is a **save index**; the newest good save is the **sounding** score. Resolves when the opening score is sounding. Options: `binary` (default `rustel` from `PATH`), `output` (a device name, or `silent` to run with no audio hardware), `prebake` and `allowLocalSamples` (below), `sampleRoots` and `samplePacks` (below). |
| `rustel_check` | Lint a score with `rustel check` and report its findings, without touching the set that is playing. Takes `source` (written to a temp file in the OS temp dir) or `path` (a score file, read only), so it works with no set running and never writes a watched score. `allowLocalSamples` grants one folder for a score that imports a local bank. |
| `rustel_update` | Write the given score text to the watched file and report the engine's verdict: the save's index and decoded source when it installed, or the refusal reason when the lint gate rejected it (the last good score keeps playing either way). |
| `rustel_stop` | Stop the set. One SIGINT stops playback and lets the tail ring out; a second SIGINT skips the wait; the child is killed only if it ignores both. |
| `rustel_samples` | Re-scan the `sampleRoots` the set was started with and rewrite the prebake it runs. The CLI watches the prebake as well as the score, so setup re-runs on the playing set: a pack that appeared after the set started becomes a bank without stopping audio. Reports the banks registered, packs over the engine's 2047-file limit, and symlinked folders not followed. |
| `rustel_status` | Report the set: alive state, the last `score_active` (decoded source text), the current save index and engine generation, recent errors, and a bounded ring of recent stream events. Before any set ran it names the entry path and points at `rustel doc`. |

Before a run starts, the extension also adds one `rustel` section to the
system prompt (`before_agent_start`): what a set, a scene and a save index
are, a six-line playable score that uses built-in synths only, `rustel doc
<name>` and `rustel reference --llm` as the lookup path, the rule that a
score cannot read the filesystem, and `rustel_check` as the lint before a
save. Pi records prompt sections and diffs them, so the crib is patched in
once rather than re-sent as a message every run.

## Sample banks

A score cannot read the filesystem, and `samples('local:...')` needs the CLI
to have granted the folder. Two options close that gap, so a score can name a
bank without carrying setup code of its own:

```js
rustel_start({ set: "~/sets/house", output: "silent",
               allowLocalSamples: ["~/samples"],
               prebake: "~/livecode/samples.js" })
```

`--prebake` is evaluated on the score's own heap before the score, and sample
loading is allowed there; `--allow-local-samples` grants a folder (one flag per
root). A prebake is static code: dynamic import is refused in native score
code ("dynamic import is disabled in native score code"), so banks are named
directly, or through a literal array and a loop.

The host does the looking when you would rather not maintain that list:

```js
rustel_start({ set: "~/sets/house",
               sampleRoots: ["~/samples"],            // scanned for bank folders
               samplePacks: ["supercontinent", "estuary-samples"] })  // optional filter
```

Each folder under a root that holds audio is a bank named after it. The
extension writes the prebake, grants every root, and reports what it did:

```
sample banks: 2 registered (estuary-samples, supercontinent)
sample banks: 93 registered; skipped VCSL (2048 files, over the 2047-file limit);
  /home/erik/sounds: 105 symlinked folder(s) not followed
```

`rustel_samples` re-runs the scan while the set plays. The rewrite lands in the
same prebake file, and the CLI watches that file, so setup re-runs on the
playing set - a pack dropped into a root mid-session joins without stopping
audio:

```
agent: rustel_samples()
       rescanned; the playing set re-runs its setup.
       sample banks: 64 registered (...)
```

Two engine rules are mirrored by discovery, so it cannot promise a bank that
playback would refuse: a single `samples('local:...')` source may name at most
2047 audio files (an oversized pack is skipped and reported), and a directory
symlink is never traversed (counted and reported). A set's own `sessions/` and
`exports/` folders and dot-folders are skipped, as the engine skips them.

## What the session hears

The child's stream is pushed into the session as context: installed saves
(with the decoded score text), refused saves (with the engine's reason) and
the set ending. Messages are coalesced to at most one per 750 ms, queued
entries are bounded, and long score text is truncated.

The push uses `pi.sendMessage` with `triggerTurn: false`: while the agent
runs, a message is delivered after the current turn; while the session is
idle it waits in the session for the next turn. The agent hears what
happened without being woken, and `rustel_status` tells the same on demand.
A message that should start a turn is the user's call, not the set's.

## Process hygiene

At most one rustel child exists per extension instance, and starting a
second set is refused while one runs. The four tools are registered with
pi's sequential execution mode, so calls in one assistant message run one
at a time and cannot race the single child. The child is stopped by the
`session_shutdown` handler when the session ends, so a set never outlives
the session (a start whose session ends before the opening score arrives
stops itself). Every buffer the extension keeps over the stream is bounded.

## Design

`src/core/` is the spawn/parse/lifecycle core with no pi imports, so another
host (an MCP server, say) could lift it unchanged; `src/index.ts` is the
thin pi-facing layer that adapts it to tool registrations. The parser
mirrors the CLI's own emitters: `score_active` (`crates/cli/src/replay.rs`,
`announce_active_score`), the `live`, `reload` and `live_error` JSON events
(`crates/cli/src/live.rs`), and the human narration (`human_live_event` in
`crates/cli/src/main.rs`) that shares the stderr stream with them.

Not built: an MCP surface for the same core.

## Development

```sh
npm test        # node --test: parser and core unit tests, load smoke,
                # and an integration test against the real rustel binary
```

The integration test runs the installed `rustel` binary (found via
`RUSTEL_BIN`, `PATH`, or `~/.cargo/bin/rustel`) against a temporary set with
`--output silent`, and skips itself when no binary is present.
