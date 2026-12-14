/** Load smoke for the pi entry: the module loads without a pi installation
 * present (its pi import is type-only), registers the six tools, the
 * shutdown handler and the system-prompt crib, and the tools answer through
 * a stub ExtensionAPI. The tools' behaviour against a real rustel child is
 * covered by integration.test.ts. */

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import factory from "../src/index.ts";
import { CRIB, CRIB_LIMIT, CRIB_TAG, EXAMPLES_DIR, MINIMAL_SCORE } from "../src/crib.ts";

type RegisteredTool = {
  name: string;
  parameters: Record<string, unknown>;
  executionMode?: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<unknown>;
};

type RegisteredHandler = (event: unknown, ctx: unknown) => unknown;

/** A minimal ExtensionAPI: enough surface for the extension to register
 * everything it offers, and to observe what it pushes. */
type StubPi = {
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, RegisteredHandler>;
  messages: Array<{ customType: string; content: string }>;
  registerTool: (definition: RegisteredTool) => void;
  on: (name: string, handler: RegisteredHandler) => void;
  sendMessage: (message: { customType: string; content: string }) => void;
};

function stubPi(): StubPi {
  const stub: StubPi = {
    tools: new Map(),
    handlers: new Map(),
    messages: [],
    registerTool: (definition) => stub.tools.set(definition.name, definition),
    on: (name, handler) => stub.handlers.set(name, handler),
    sendMessage: (message) =>
      stub.messages.push({ customType: message.customType, content: message.content }),
  };
  return stub;
}

test("the entry registers the six tools, the shutdown handler and the crib", async () => {
  const pi = stubPi();
  await factory(pi as unknown as never);
  assert.deepEqual(
    [...pi.tools.keys()].sort(),
    [
      "rustel_check",
      "rustel_samples",
      "rustel_start",
      "rustel_status",
      "rustel_stop",
      "rustel_update",
    ],
  );
  assert.ok(pi.handlers.has("session_shutdown"), "session_shutdown must be handled");
  assert.ok(pi.handlers.has("before_agent_start"), "the crib is injected before a run");
  for (const tool of pi.tools.values()) {
    assert.equal(
      tool.executionMode,
      "sequential",
      `${tool.name} must not run concurrently with the other rustel tools`,
    );
    const schema = tool.parameters as { type?: string; required?: string[] };
    assert.equal(schema.type, "object", `${tool.name} takes an object`);
    assert.ok(
      schema.required === undefined || Array.isArray(schema.required),
      `${tool.name} declares its required arguments`,
    );
  }
  const start = pi.tools.get("rustel_start").parameters as { required?: string[] };
  const update = pi.tools.get("rustel_update").parameters as { required?: string[] };
  assert.deepEqual(start.required, ["set"]);
  assert.deepEqual(update.required, ["source"]);
});

test("the status tool names the entry path when no set was started", async () => {
  const pi = stubPi();
  await factory(pi as unknown as never);
  const status = pi.tools.get("rustel_status");
  assert.ok(status !== undefined);
  const result = (await status.execute("id", {}, undefined, undefined, {
    cwd: process.cwd(),
  })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
  assert.equal(result.isError, undefined);
  const text = result.content[0].text;
  assert.match(text, /no set has run/);
  assert.match(text, /extension is loaded/);
  assert.match(text, /set folder/);
  assert.match(text, /score file/);
  assert.match(text, /rustel doc/);
});

test("the crib is one diffed section under the cap, with the minimal score", async () => {
  const pi = stubPi();
  await factory(pi as unknown as never);
  const handler = pi.handlers.get("before_agent_start");
  assert.ok(handler !== undefined);
  const options = { sections: { preamble: "base prompt" } };
  const returned = await handler(
    { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "", systemPromptOptions: options },
    { cwd: process.cwd() },
  );
  assert.equal(returned, undefined, "a section is patched by the prompt diff, not a message");
  assert.equal(options.sections.preamble, "base prompt", "other sections are kept");
  const crib = options.sections[CRIB_TAG];
  assert.equal(crib, CRIB);
  assert.ok(crib.length <= CRIB_LIMIT, `the crib is ${crib.length} chars, over ${CRIB_LIMIT}`);
  assert.ok(crib.trim().split("\n").length <= 16, "the crib stays a crib");
  assert.ok(crib.includes(MINIMAL_SCORE), "the minimal score is copyable from the crib");
  assert.match(crib, /rustel doc <name>/);
  assert.match(crib, /rustel reference --llm/);
  assert.match(crib, /save index/);
  assert.match(crib, /cannot read the filesystem/);
  assert.ok(crib.includes(EXAMPLES_DIR), "the shipped example set is named by path");
  assert.match(crib, /rustel_check/);
  assert.match(crib, /rustel_stop/);
});

/** A stand-in for `rustel play`: it narrates the argv it was given and
 * announces one save on stderr, then waits, so a test can read exactly what
 * the extension spawned without an engine, a set or an audio device. */
function writeFakeRustel(dir: string): string {
  const path = join(dir, "fake-rustel");
  writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      'process.stderr.write(`argv: ${args.join(" ")}\\n`);',
      'const source = Buffer.from(process.argv[3] ?? "").toString("base64");',
      'process.stderr.write(`${JSON.stringify({ score_active: { t: 0, index: 1, of: 1, source } })}\\n`);',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}

test("a single score file starts as that file and is passed as the play target", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-rustel-file-start-"));
  const pi = stubPi();
  try {
    const score = join(dir, "205-sick-beat.rustel");
    writeFileSync(score, 's("bd*4")\n');
    const binary = writeFakeRustel(dir);
    await factory(pi as unknown as never);
    const start = pi.tools.get("rustel_start");
    const status = pi.tools.get("rustel_status");
    const stop = pi.tools.get("rustel_stop");
    assert.ok(start !== undefined && status !== undefined && stop !== undefined);
    const started = (await start.execute(
      "id",
      { set: score, binary },
      undefined,
      undefined,
      { cwd: dir },
    )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
    assert.equal(started.isError, undefined, started.content[0].text);
    assert.match(started.content[0].text, /playing the score file/);

    const reported = (await status.execute("id", {}, undefined, undefined, {
      cwd: dir,
    })) as {
      details: { status: { events: Array<{ event: { kind: string; text?: string } }> } };
    };
    const argv = reported.details.status.events
      .map((entry) => entry.event)
      .filter((event) => event.kind === "narration" && event.text?.startsWith("argv: "))
      .map((event) => event.text);
    assert.deepEqual(argv, [
      `argv: play ${score} --watch --score-events --no-save-session`,
    ]);
    await stop.execute("id", {}, undefined, undefined, { cwd: dir });
  } finally {
    await pi.tools.get("rustel_stop")?.execute("id", {}, undefined, undefined, { cwd: dir });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the check tool takes exactly one of source or path", async () => {
  const pi = stubPi();
  await factory(pi as unknown as never);
  const check = pi.tools.get("rustel_check");
  assert.ok(check !== undefined);
  for (const params of [{}, { source: 's("bd")\n', path: "score.strudel" }]) {
    const refused = (await check.execute("id", params, undefined, undefined, {
      cwd: process.cwd(),
    })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /exactly one of source/);
  }
});

test("the check tool refuses honestly when the binary is missing", async () => {
  const pi = stubPi();
  await factory(pi as unknown as never);
  const check = pi.tools.get("rustel_check");
  assert.ok(check !== undefined);
  const refused = (await check.execute(
    "id",
    { source: 's("bd")\n', binary: "/nonexistent/rustel" },
    undefined,
    undefined,
    { cwd: process.cwd() },
  )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /could not run/);
  assert.match(refused.content[0].text, /\/nonexistent\/rustel/);
});

test("a leading ~ in a path argument resolves under the home directory", async () => {
  const pi = stubPi();
  await factory(pi as unknown as never);
  const start = pi.tools.get("rustel_start");
  const check = pi.tools.get("rustel_check");
  assert.ok(start !== undefined && check !== undefined);

  const missingSet = join(homedir(), "__pi_rustel_no_such_set__");
  const refused = (await start.execute(
    "id",
    { set: "~/__pi_rustel_no_such_set__" },
    undefined,
    undefined,
    { cwd: tmpdir() },
  )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  assert.equal(refused.isError, true);
  assert.ok(
    refused.content[0].text.includes(missingSet),
    `the tilde is expanded, not taken as a folder name: ${refused.content[0].text}`,
  );

  const missingScore = join(homedir(), "__pi_rustel_no_such_score__.strudel");
  const linted = (await check.execute(
    "id",
    { path: "~/__pi_rustel_no_such_score__.strudel" },
    undefined,
    undefined,
    { cwd: tmpdir() },
  )) as { content: Array<{ type: string; text: string }> };
  assert.ok(
    linted.content[0].text.includes(missingScore),
    `the tilde is expanded for a lint path too: ${linted.content[0].text}`,
  );
});

test("a start on a set folder that does not exist fails honestly", async () => {
  const pi = stubPi();
  await factory(pi as unknown as never);
  const start = pi.tools.get("rustel_start");
  assert.ok(start !== undefined);
  const refused = (await start.execute(
    "id",
    { set: "/nonexistent/set" },
    undefined,
    undefined,
    { cwd: process.cwd() },
  )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /does not exist/);
  assert.equal(pi.messages.length, 0, "a failed start pushes no session message");
});

test("update and stop say so when no set runs", async () => {
  const pi = stubPi();
  await factory(pi as unknown as never);
  const update = pi.tools.get("rustel_update");
  const stop = pi.tools.get("rustel_stop");
  assert.ok(update !== undefined && stop !== undefined);
  const refused = (await update.execute("id", { source: 's("bd")\n' }, undefined, undefined, {
    cwd: process.cwd(),
  })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /no set is running/);
  const stopped = (await stop.execute("id", {}, undefined, undefined, {
    cwd: process.cwd(),
  })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  assert.equal(stopped.isError, undefined);
  assert.match(stopped.content[0].text, /no set was running/);
});
