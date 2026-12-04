/**
 * Sample-bank discovery for a set, kept pi-free like the rest of ./core/.
 *
 * A score cannot read the filesystem: a prebake runs on the score's own heap
 * with no `fs` and dynamic import is refused there ("dynamic import is
 * disabled in native score code"). So the host does the looking: this module
 * scans a folder tree for bank folders and writes the prebake a score needs,
 * which the host then hands to the CLI as `--prebake <file>` beside one
 * `--allow-local-samples <root>` per granted root.
 *
 * Two rules come from the engine and are mirrored here so discovery cannot
 * promise more than playback delivers:
 *
 * - A score's `samples('local:...')` scan refuses a source above
 *   `SAMPLE_BANK_CAPACITY - 1` audio files (crates/runtime/src/samples/
 *   folders.rs), so a too-big pack is reported and left out instead of
 *   failing the whole prebake at playback time.
 * - Directory symlinks are never traversed (the scanner reads `file_type`,
 *   which describes the link), so a symlinked bank is reported, not followed.
 */

import { readdirSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/** The file ceiling one `samples('local:...')` source may reach: the
 * runtime's `SAMPLE_BANK_CAPACITY - 1`. */
export const SCORE_LOCAL_PACK_FILE_LIMIT = 2047;

/** Extensions the engine decodes as a sample (crates/runtime/src/samples/
 * folders.rs `sample_audio_kind`). Anything else is not counted, and a folder
 * of only other files is not a bank. */
const AUDIO_EXTENSIONS = new Set([
  ".wav",
  ".mp3",
  ".ogg",
  ".oga",
  ".mp4",
  ".m4v",
  ".mov",
  ".mkv",
  ".webm",
]);

export type PackScan = {
  /** The folder's name: the bank name the score writes. */
  name: string;
  /** Audio files found under it, counted no further than the limit. */
  files: number;
  /** Whether it holds more audio than one `samples()` source may carry. */
  tooBig: boolean;
};

export type SampleScan = {
  /** Bank folders that may be imported. */
  packs: PackScan[];
  /** Audio files sitting directly in the root: one bank named after it. */
  looseFiles: number;
  /** Directory symlinks met and not traversed. */
  symlinkedDirectories: number;
};

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}

/** Count the audio files under one folder, stopping once `limit` is passed:
 * the answer only has to say "too big", not how big. */
function countAudio(directory: string, limit: number): number {
  let count = 0;
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      count += countAudio(path, limit - count);
    } else if (entry.isFile() && AUDIO_EXTENSIONS.has(extensionOf(entry.name))) {
      count += 1;
    }
    if (count > limit) return count;
  }
  return count;
}

/** Folders a set keeps its own work in: the engine's walk does not enter them
 * at the root (`skip_at_root`, crates/runtime/src/samples/folders.rs), so a
 * season of takes cannot spend the entry budget on samples beside them. */
const SKIP_AT_ROOT = new Set(["sessions", "exports"]);

/**
 * Scan a granted root for the banks a prebake can register.
 *
 * Only the root's own direct children are considered: the engine names a bank
 * after the folder holding the audio, so a nested pack is imported by naming
 * that folder, not by walking further in.
 */
export function scanSampleRoot(
  root: string,
  limit: number = SCORE_LOCAL_PACK_FILE_LIMIT,
): SampleScan {
  const scan: SampleScan = { packs: [], looseFiles: 0, symlinkedDirectories: 0 };
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return scan;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (SKIP_AT_ROOT.has(entry.name)) continue;
    if (entry.isSymbolicLink()) {
      scan.symlinkedDirectories += 1;
      continue;
    }
    if (entry.isFile()) {
      if (AUDIO_EXTENSIONS.has(extensionOf(entry.name))) scan.looseFiles += 1;
      continue;
    }
    if (!entry.isDirectory()) continue;
    const files = countAudio(join(root, entry.name), limit);
    if (files === 0) continue;
    scan.packs.push({ name: entry.name, files, tooBig: files > limit });
  }
  return scan;
}

/**
 * The prebake source for a list of packs.
 *
 * Static lines, not a loop over data the score cannot load: a prebake may not
 * import anything, and a literal array plus `for` is the one dynamic shape
 * the score heap allows. One `samples()` call per pack keeps each source
 * inside the engine's per-source file ceiling.
 */
export function prebakeSource(packs: string[]): string {
  const lines = [
    "// Sample banks for this set, written by pi-rustel.",
    "// One samples() call per pack: the engine caps a single local source at",
    `// ${SCORE_LOCAL_PACK_FILE_LIMIT} audio files.`,
    "",
  ];
  for (const pack of packs) {
    lines.push(`samples('local:${pack.replace(/'/g, "\\'")}')`);
  }
  return lines.join("\n") + "\n";
}

/** Write the prebake into a fresh temporary directory and return its path. */
export function writePrebake(packs: string[]): string {
  const directory = mkdtempSync(join(tmpdir(), "pi-rustel-prebake-"));
  const path = join(directory, "samples.strudel");
  writeFileSync(path, prebakeSource(packs), "utf8");
  return path;
}

/** Read a prebake back, for tests and for reporting what was handed over. */
export function readPrebake(path: string): string {
  return readFileSync(path, "utf8");
}
