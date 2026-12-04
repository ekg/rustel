/**
 * Sample discovery: the extension's half of registering banks.
 *
 * The rules mirror the engine's own scan (crates/runtime/src/samples/
 * folders.rs): folders are banks, a single local source may name at most 2047
 * audio files, and a directory symlink is never traversed. These tests pin the
 * mirror, so discovery cannot promise a bank playback refuses.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SCORE_LOCAL_PACK_FILE_LIMIT,
  prebakeSource,
  scanSampleRoot,
  writePrebake,
} from "../src/core/samples.ts";
import { playArgs } from "../src/core/rustel.ts";

function tree(): string {
  return mkdtempSync(join(tmpdir(), "pi-rustel-samples-"));
}

function touch(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "not really audio", "utf8");
}

test("a folder of audio is a pack, and its name is the bank the score writes", () => {
  const root = tree();
  touch(join(root, "kicks", "k0.wav"));
  touch(join(root, "kicks", "k1.wav"));
  touch(join(root, "kicks", "sounds-info.txt"));
  touch(join(root, "vox", "a.ogg"));

  const scan = scanSampleRoot(root);
  assert.deepEqual(
    scan.packs.map((pack) => [pack.name, pack.files, pack.tooBig]),
    [
      ["kicks", 2, false],
      ["vox", 1, false],
    ],
    "audio counts, the text file does not, and the order is stable",
  );
});

test("audio sitting directly in the root counts as one bank's worth of files", () => {
  const root = tree();
  touch(join(root, "one.wav"));
  touch(join(root, "two.mp3"));
  touch(join(root, "README.txt"));

  const scan = scanSampleRoot(root);
  assert.equal(scan.looseFiles, 2);
  assert.deepEqual(scan.packs, [], "a loose file is not a pack folder");
});

test("a pack over the engine's per-source ceiling is reported, not registered", () => {
  const root = tree();
  for (let index = 0; index < 4; index += 1) {
    touch(join(root, "big", `b${index}.wav`));
  }
  const scan = scanSampleRoot(root, 3);
  assert.deepEqual(
    scan.packs.map((pack) => [pack.name, pack.tooBig]),
    [["big", true]],
    "the limit is the engine's 2047 by default and a caller may lower it",
  );
  assert.equal(SCORE_LOCAL_PACK_FILE_LIMIT, 2047);
});

test("a symlinked folder is counted and not followed, as the engine refuses it", () => {
  const root = tree();
  touch(join(root, "real", "r.wav"));
  const elsewhere = tree();
  touch(join(elsewhere, "linked", "l.wav"));
  symlinkSync(join(elsewhere, "linked"), join(root, "linked"));

  const scan = scanSampleRoot(root);
  assert.deepEqual(
    scan.packs.map((pack) => pack.name),
    ["real"],
    "the link is not a bank: the engine's walk reads file_type, which describes the link",
  );
  assert.equal(scan.symlinkedDirectories, 1);
});

test("dot-folders and a set's own work folders are skipped", () => {
  const root = tree();
  touch(join(root, ".git", "objects", "x.wav"));
  touch(join(root, "sessions", "take.wav"));
  touch(join(root, "exports", "out.wav"));
  touch(join(root, "kicks", "k.wav"));
  const scan = scanSampleRoot(root);
  assert.deepEqual(
    scan.packs.map((pack) => pack.name),
    ["kicks"],
    "dot-folders are skipped, and so are sessions/ and exports/ as the engine skips them",
  );
});

test("the prebake names one samples() call per pack and imports nothing", () => {
  const source = prebakeSource(["kicks", "vox"]);
  assert.match(source, /samples\('local:kicks'\)/);
  assert.match(source, /samples\('local:vox'\)/);
  assert.doesNotMatch(source, /import/, "a prebake may not import: the score heap refuses it");
  assert.equal(source.split("\n").filter((line) => line.startsWith("samples(")).length, 2);
});

test("a pack name with a quote cannot break out of the samples() call", () => {
  const source = prebakeSource(["it's"]);
  assert.match(source, /samples\('local:it\\'s'\)/);
});

test("the written prebake is the source the caller asked for", () => {
  const path = writePrebake(["kicks"]);
  assert.equal(readFileSync(path, "utf8"), prebakeSource(["kicks"]));
});

test("the play arguments carry the grants and the prebake, in that order", () => {
  assert.deepEqual(playArgs("/set/one.strudel"), [
    "play",
    "/set/one.strudel",
    "--watch",
    "--score-events",
    "--no-save-session",
  ]);
  assert.deepEqual(
    playArgs("/set/one.strudel", {
      output: "silent",
      allowLocalSamples: ["/samples", "/kits"],
      prebake: "/tmp/samples.strudel",
    }),
    [
      "play",
      "/set/one.strudel",
      "--watch",
      "--score-events",
      "--no-save-session",
      "--output",
      "silent",
      "--allow-local-samples",
      "/samples",
      "--allow-local-samples",
      "/kits",
      "--prebake",
      "/tmp/samples.strudel",
    ],
    "each grant is its own flag, because the CLI takes one directory per flag",
  );
});
