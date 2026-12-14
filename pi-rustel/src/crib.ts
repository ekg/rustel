/**
 * The one system-prompt section this extension adds, so a cold session knows
 * the entry path before its first tool call.
 *
 * It is a section, not a message: Pi keys `systemPromptOptions.sections` by
 * tag and patches the model's prompt with only what changed, while a returned
 * `message` would be appended to the transcript on every run.
 */

import { fileURLToPath } from "node:url";

import { SCENE_EXTENSION } from "./core/rustel.ts";

/** The shipped example set, named in the crib by absolute path so a cold
 * session can copy it without knowing where the package was installed. */
export const EXAMPLES_DIR = fileURLToPath(
  new URL("../examples/hello", import.meta.url),
);

/** Tag of the injected section; Pi wraps it in `<rustel>…</rustel>`. */
export const CRIB_TAG = "rustel";

/** Files a score may be written in: the scene extension the studio loads,
 * and the engine's own. */
const SCORE_EXTENSIONS = [SCENE_EXTENSION, "rustel"];

/**
 * One minimal scene. Built-in synths only - `sawtooth`, `triangle`, `sine`,
 * `square` and `white` are oscillators, not sample packs - so the score plays
 * with no local bank and no network. `rustel check` lints it clean.
 */
export const MINIMAL_SCORE = `setcpm(120 / 4)                                   // one cycle per bar
$: note("c2*4").s("sawtooth").lpf(700)            // one $: track per line
$: note("c4 eb4 g4 bb4").s("triangle").room(0.5)  // notes are letter+octave
$: s("white*8").gain(0.05)                        // built-in noise hat
$: note("g4 f4 eb4 d4").s("sine").slow(2)         // one note every two cycles
$: note("c5 ~ ~ eb5").s("square").gain(0.08)`;

/** Character cap for the section: it is injected into every run's prompt, so
 * it stays a crib rather than a manual. A test holds it to this. */
export const CRIB_LIMIT = 1_400;

export const CRIB = `Rustel live-coding is loaded: the rustel_* tools come from the pi-rustel extension.
A set is a folder of songs: each .${SCENE_EXTENSION} file is one scene (a complete score), each
save of the watched scene is a save index, and the newest good save is the sounding score.
rustel_start takes a set folder (its scenes are the songs) or a single .${SCORE_EXTENSIONS.join("/")} score file.
A minimal scene, built-in synths only, so it plays with no samples and no network:
${MINIMAL_SCORE}
Example set to copy: ${EXAMPLES_DIR} (two commented scenes, both play).
Look names up with "rustel doc <name>"; "rustel reference --llm" is the whole language, "rustel --help" the commands.
A score cannot read the filesystem: a local sample bank needs sampleRoots (or a prebake plus allowLocalSamples) on rustel_start, never a path in the score.
rustel_check lints a score without touching the sounding one; lint before rustel_update overwrites it.
rustel_stop ends a set once the change you asked for is in.`;
