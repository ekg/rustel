/** Integration test against the real installed rustel binary: one set,
 * started, updated, refused, stopped. No audio is attempted - the set runs
 * with `--output silent`, so the machine needs no audio device. The test
 * skips when no rustel binary can be found. */

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RustelProcess, SCENE_EXTENSION } from "../src/core/rustel.ts";
import { checkScoreFile } from "../src/core/check.ts";
import { prebakeSource, scanSampleRoot, writePrebake } from "../src/core/samples.ts";
import { MINIMAL_SCORE } from "../src/crib.ts";
import factory from "../src/index.ts";

/** Write a 100 ms 440 Hz tone as a 16-bit PCM WAV, so a bank that names it
 * really loads. The rescan test needs playable files: the player refuses a
 * replacement score whose every onset fails to load, and a placeholder
 * could not prove the rescanned bank plays (crates/runtime/src/live.rs,
 * "the new score could not be played"). */
function writeTone(path: string): void {
  const rate = 48_000;
  const frames = 4_800;
  const pcm = Buffer.alloc(frames * 2);
  for (let frame = 0; frame < frames; frame += 1) {
    pcm.writeInt16LE(
      Math.round(12_000 * Math.sin((2 * Math.PI * 440 * frame) / rate)),
      frame * 2,
    );
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  writeFileSync(path, Buffer.concat([header, pcm]));
}

/** The first candidate that answers `--version`: $RUSTEL_BIN, `rustel` from
 * PATH, then the cargo install root this machine uses. */
function resolveBinary(): string | null {
  const candidates = [
    process.env.RUSTEL_BIN,
    "rustel",
    join(homedir(), ".cargo", "bin", "rustel"),
  ].filter((candidate): candidate is string => candidate !== undefined && candidate !== "");
  for (const candidate of candidates) {
    if (candidate.includes(sep)) {
      if (existsSync(candidate)) {
        return candidate;
      }
      continue;
    }
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.error === undefined) {
      return candidate;
    }
  }
  return null;
}

const BINARY = resolveBinary();
const skipWhenAbsent = BINARY === null ? "no rustel binary found" : false;

test(
  "a set plays, installs a save, refuses a broken save and stops",
  { skip: skipWhenAbsent },
  async () => {
    const setPath = mkdtempSync(join(tmpdir(), "pi-rustel-integration-"));
    const scorePath = join(setPath, "score.strudel");
    writeFileSync(scorePath, 's("bd")\n');
    
    const live = new RustelProcess();
    try {
      await live.start(setPath, { binary: BINARY as string, output: "silent" });

      // The set opened on its first scene and announced it.
      let status = live.status();
      assert.equal(status.running, true);
      assert.equal(status.scorePath, scorePath);
      assert.equal(status.active?.index, 1);
      assert.equal(status.active?.source, 's("bd")\n');

      // A good save installs: the index rises and the source decodes.
      const installed = await live.update('s("bd").slow(2)\n');
      assert.ok(installed.outcome === "installed", JSON.stringify(installed));
      assert.equal(installed.index, 2);
      assert.equal(installed.source, 's("bd").slow(2)\n');
      status = live.status();
      assert.equal(status.active?.index, 2);
      assert.equal(status.active?.source, 's("bd").slow(2)\n');

      // A broken save is refused by the lint gate: the last good score
      // keeps playing and the reason names the fault.
      const refused = await live.update("this is (broken\n");
      assert.ok(refused.outcome === "rejected", JSON.stringify(refused));
      assert.match(refused.reason, /javascript/);
      status = live.status();
      assert.equal(status.active?.index, 2, "the refused save must not bump the index");
      assert.equal(status.active?.source, 's("bd").slow(2)\n');
      const errors = status.recentErrors;
      assert.ok(errors.length > 0, "the refusal is kept as a recent error");
      assert.match(errors[errors.length - 1].message, /javascript/);

      // The events the set produced are held, bounded, for status.
      const events = live.status().events;
      assert.ok(events.length > 0);
      assert.ok(events.length <= 64);

      // One SIGINT stops the set cleanly.
      const stop = await live.stop();
      assert.ok(
        stop.outcome === "stopped" || stop.outcome === "quit",
        `the set should stop on SIGINT, not ${stop.outcome}`,
      );
      assert.equal(live.running, false);
      assert.equal(live.status().running, false);
    } finally {
      await live.stop();
      rmSync(setPath, { recursive: true, force: true });
    }
  },
);

test(
  "a stopped set may be started again",
  { skip: skipWhenAbsent },
  async () => {
    const setPath = mkdtempSync(join(tmpdir(), "pi-rustel-integration-"));
    writeFileSync(join(setPath, "score.strudel"), 's("bd")\n');
    const live = new RustelProcess();
    try {
      await live.start(setPath, { binary: BINARY as string, output: "silent" });
      await live.stop();
      await live.start(setPath, { binary: BINARY as string, output: "silent" });
      const status = live.status();
      assert.equal(status.running, true);
      assert.equal(status.active?.index, 1, "a new set opens on save 1");
      await live.stop();
    } finally {
      await live.stop();
      rmSync(setPath, { recursive: true, force: true });
    }
  },
);

test(
  "a timed-out update leaves no stale waiter behind",
  { skip: skipWhenAbsent },
  async () => {
    const setPath = mkdtempSync(join(tmpdir(), "pi-rustel-integration-"));
    writeFileSync(join(setPath, "score.strudel"), 's("bd")\n');
    const live = new RustelProcess();
    try {
      await live.start(setPath, { binary: BINARY as string, output: "silent" });
      const unknown = await live.update('s("bd").slow(2)\n', 1);
      assert.ok(unknown.outcome === "unknown", JSON.stringify(unknown));
      // The cleanup is not observable through the public surface (a settled
      // promise is harmless to re-finish), so the regression test looks at
      // the waiters the process itself keeps: the timed-out one must go, or
      // every timed-out update would leak a closure that observe then
      // visits on every later stream event.
      const waiters = (live as unknown as { waiters: unknown[] }).waiters;
      assert.equal(waiters.length, 0, "the timed-out waiter must be removed");
      // The set still reads the next verdict.
      const installed = await live.update('s("bd").slow(2)\n');
      assert.ok(installed.outcome === "installed", JSON.stringify(installed));
      await live.stop();
    } finally {
      await live.stop();
      rmSync(setPath, { recursive: true, force: true });
    }
  },
);

/** The smallest ExtensionAPI the tool layer needs: capture the registered
 * tools so a test can call them the way pi would. */
function stubPi() {
  const tools = new Map<
    string,
    {
      execute: (
        toolCallId: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: unknown,
      ) => Promise<{
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      }>;
    }
  >();
  return {
    tools,
    registerTool: (definition: { name: string }) =>
      tools.set(definition.name, definition as never),
    on: () => {},
    sendMessage: () => {},
  };
}

test(
  "a start that returns after its signal aborted stops the set",
  { skip: skipWhenAbsent },
  async () => {
    const setPath = mkdtempSync(join(tmpdir(), "pi-rustel-integration-"));
    writeFileSync(join(setPath, "score.strudel"), 's("bd")\n');
    const pi = stubPi();
    factory(pi as unknown as never);
    const start = pi.tools.get("rustel_start");
    const status = pi.tools.get("rustel_status");
    const stop = pi.tools.get("rustel_stop");
    assert.ok(start !== undefined && status !== undefined && stop !== undefined);
    const controller = new AbortController();
    controller.abort();
    try {
      const refused = await start.execute(
        "id",
        { set: setPath, binary: BINARY, output: "silent" },
        controller.signal,
        undefined,
        { cwd: process.cwd() },
      );
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /the session ended while the set was starting/);
      // The aborted start must not install the set: shutdown has already
      // run by now, so nothing else would stop the child.
      const reported = await status.execute("id", {}, undefined, undefined, {
        cwd: process.cwd(),
      });
      assert.match(reported.content[0].text, /no set has run/);
      await stop.execute("id", {}, undefined, undefined, { cwd: process.cwd() });
    } finally {
      await stop.execute("id", {}, undefined, undefined, { cwd: process.cwd() });
      rmSync(setPath, { recursive: true, force: true });
    }
  },
);

test(
  "a single score file is played as its own set",
  { skip: skipWhenAbsent },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-rustel-file-set-"));
    const scorePath = join(dir, "205-sick-beat.rustel");
    writeFileSync(scorePath, MINIMAL_SCORE);
    const live = new RustelProcess();
    try {
      await live.start(scorePath, { binary: BINARY as string, output: "silent" });
      const status = live.status();
      assert.equal(status.running, true);
      assert.equal(status.setPath, scorePath, "the file is the set it plays");
      assert.equal(status.scorePath, scorePath, "the file is the watched score");
      assert.equal(status.active?.index, 1);
      // The watch follows the same file, so a save reloads it.
      const installed = await live.update('s("bd*4").slow(2)\n');
      assert.ok(installed.outcome === "installed", JSON.stringify(installed));
      assert.equal(installed.index, 2);
      assert.equal(readFileSync(scorePath, "utf8"), 's("bd*4").slow(2)\n');
    } finally {
      await live.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "rustel_check lints a good score and a broken one with no set running",
  { skip: skipWhenAbsent },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-rustel-check-"));
    const pi = stubPi();
    factory(pi as unknown as never);
    const check = pi.tools.get("rustel_check");
    const status = pi.tools.get("rustel_status");
    assert.ok(check !== undefined && status !== undefined);
    try {
      // A source lint goes through a temp file of its own creation.
      const good = await check.execute(
        "id",
        { source: MINIMAL_SCORE, binary: BINARY },
        undefined,
        undefined,
        { cwd: dir },
      );
      assert.equal(good.isError, undefined, good.content[0].text);
      assert.match(good.content[0].text, /lints clean/);
      assert.deepEqual(readdirSync(dir), [], "a source lint writes nothing into the set folder");

      const broken = await check.execute(
        "id",
        { source: 's("bd*4\n', binary: BINARY },
        undefined,
        undefined,
        { cwd: dir },
      );
      assert.equal(broken.isError, undefined, "findings are the answer, not a tool failure");
      assert.match(broken.content[0].text, /has findings/);
      assert.match(broken.content[0].text, /syntax/);
      assert.deepEqual(readdirSync(dir), [], "a broken candidate is not left behind");

      // A path lint reads the file and never writes it.
      const scorePath = join(dir, "score.strudel");
      writeFileSync(scorePath, 's("bd")\n');
      const linted = await check.execute(
        "id",
        { path: scorePath, binary: BINARY },
        undefined,
        undefined,
        { cwd: dir },
      );
      assert.equal(linted.isError, undefined, linted.content[0].text);
      assert.match(linted.content[0].text, /lints clean/);
      assert.equal(readFileSync(scorePath, "utf8"), 's("bd")\n', "the score is untouched");
      assert.deepEqual(readdirSync(dir), ["score.strudel"], "the lint created no file either");

      // None of that started or ended a set.
      const reported = await status.execute("id", {}, undefined, undefined, { cwd: dir });
      assert.match(reported.content[0].text, /no set has run/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "a prebake registers discovered banks so the score names none",
  { skip: skipWhenAbsent },
  async () => {
    // A pack folder the engine will see as a bank, holding the one sample the
    // set folder already has, so no network and no real library is needed.
    const root = mkdtempSync(join(tmpdir(), "pi-rustel-samples-root-"));
    const setPath = mkdtempSync(join(tmpdir(), "pi-rustel-samples-set-"));
    const packSource = join(setPath, "kick.wav");
    writeFileSync(packSource, "not decoded: the name only has to resolve");
    mkdirSync(join(root, "kits"), { recursive: true });
    writeFileSync(join(root, "kits", "k.wav"), "not decoded either");

    // The score names the bank and never calls samples(): the prebake does.
    const scorePath = join(setPath, "score.strudel");
    writeFileSync(scorePath, 's("kits")\n');

    const scan = scanSampleRoot(root);
    assert.deepEqual(
      scan.packs.map((pack) => pack.name),
      ["kits"],
      "discovery sees the pack the engine will name",
    );
    const prebake = writePrebake(scan.packs.map((pack) => pack.name));

    const live = new RustelProcess();
    try {
      await live.start(setPath, {
        binary: BINARY as string,
        output: "silent",
        allowLocalSamples: [root],
        prebake,
      });
      const status = live.status();
      assert.equal(status.running, true);
      assert.equal(status.active?.source, 's("kits")\n');
      // A bank the prebake registered resolves; an unregistered name does not.
      const unknown = live
        .status()
        .recentErrors.map((error) => error.message)
        .filter((message) => message.includes("kits"));
      assert.deepEqual(unknown, [], `the prebake's bank must load, saw ${JSON.stringify(unknown)}`);
    } finally {
      await live.stop();
      rmSync(setPath, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
      rmSync(dirname(prebake), { recursive: true, force: true });
    }
  },
);

test(
  "a rescan pulls a pack added after the set started into the playing set",
  { skip: skipWhenAbsent },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-rustel-rescan-root-"));
    const setPath = mkdtempSync(join(tmpdir(), "pi-rustel-rescan-set-"));
    mkdirSync(join(root, "first"), { recursive: true });
    writeTone(join(root, "first", "a.wav"));
    writeFileSync(join(setPath, "score.strudel"), 's("first")\n');

    const live = new RustelProcess();
    try {
      await live.start(setPath, {
        binary: BINARY as string,
        output: "silent",
        sampleRoots: [root],
      });
      const before = live.sampleReport();
      assert.deepEqual(before?.packs, ["first"], "start registers what is there");

      // A pack that appears while the set plays: discovery cannot know it, a
      // rescan must, and the CLI's watch on the prebake makes it live.
      mkdirSync(join(root, "second"), { recursive: true });
      writeTone(join(root, "second", "b.wav"));
      const after = live.rescanSamples();
      assert.deepEqual(after.packs, ["first", "second"], "the rescan sees the new pack");
      assert.equal(live.sampleReport()?.packs.length, 2, "the report follows the rescan");

      // The prebake the set runs was rewritten, which is what the watch reacts to.
      assert.equal(readFileSync(after.prebake, "utf8"), prebakeSource(["first", "second"]));

      // And the bank really is playable in the running set.
      const installed = await live.update('s("second")\n');
      assert.ok(installed.outcome === "installed", JSON.stringify(installed));
      const warnings = live
        .status()
        .recentErrors.map((error) => error.message)
        .filter((message) => message.includes("second"));
      assert.deepEqual(
        warnings,
        [],
        `the rescanned bank must load in the playing set, saw ${JSON.stringify(warnings)}`,
      );
    } finally {
      await live.stop();
      rmSync(setPath, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "the shipped example set lints clean, one scene at a time",
  { skip: skipWhenAbsent },
  () => {
    const examples = fileURLToPath(new URL("../examples/hello", import.meta.url));
    const scenes = readdirSync(examples)
      .filter((name) => name.endsWith(`.${SCENE_EXTENSION}`))
      .sort();
    assert.deepEqual(
      scenes,
      ["00-hello.strudel", "01-drop.strudel"],
      "the example set ships the two scenes the README names",
    );
    for (const scene of scenes) {
      const outcome = checkScoreFile(join(examples, scene), { binary: BINARY as string });
      assert.equal(outcome.ok, true, `${scene}: ${outcome.findings}`);
    }
  },
);
