/**
 * pi-rustel: a pi extension that gives agents tools to live-code Rustel.
 *
 * This file is the thin pi-facing layer: it registers the six `rustel_*`
 * tools, turns the core's stream events into session context messages, adds
 * the one-page crib to the system prompt, and stops the child when the
 * session ends. The spawn/parse/lifecycle core in ./core/ has no pi imports,
 * so another host could lift it unchanged.
 *
 * Install: a `packages` entry in a settings file (for example
 * `"../../rustel/pi-rustel"`, which resolves from that project's `.pi/`
 * directory), or run `pi -e pi-rustel/src/index.ts` for a quick test.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  RustelProcess,
  type RustelStatus,
  type StopOutcome,
  type UpdateOutcome,
  type SampleReport,
} from "./core/rustel.ts";
import {
  checkScoreFile,
  checkScoreSource,
  type CheckOptions,
  type CheckOutcome,
} from "./core/check.ts";
import { CRIB, CRIB_TAG } from "./crib.ts";
import type { RustelEvent } from "./core/events.ts";

/** Messages pushed into the session context are coalesced to at most one
 * per this many milliseconds, so a chatty set cannot flood the context. */
const FEED_MIN_INTERVAL_MS = 750;
/** How many pending feed lines may wait for the next send window. */
const FEED_QUEUE_LIMIT = 32;
/** Score text in a context message is cut here, with a marker. */
const FEED_SOURCE_LIMIT = 2_000;

/**
 * Bounded, rate-limited delivery of rustel events to the session.
 *
 * Lines offered while a send window is open wait for the next one; a window
 * sends everything it holds as one message. Overflow drops the oldest line
 * and says how many went.
 */
class SessionFeed {
  private readonly send: (text: string) => void;
  private pending: string[] = [];
  private dropped = 0;
  private lastSendMs = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(send: (text: string) => void) {
    this.send = send;
  }

  offer(line: string): void {
    if (this.pending.length >= FEED_QUEUE_LIMIT) {
      this.pending.shift();
      this.dropped += 1;
    }
    this.pending.push(line);
    this.deliverWhenAllowed();
  }

  /** Stop holding lines; whatever waits is sent now. */
  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.lastSendMs = 0;
    this.deliver();
  }

  private deliverWhenAllowed(): void {
    const wait = FEED_MIN_INTERVAL_MS - (Date.now() - this.lastSendMs);
    if (wait <= 0) {
      if (this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.deliver();
    } else if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.deliver();
      }, wait);
    }
  }

  private deliver(): void {
    if (this.pending.length === 0) {
      return;
    }
    const lines = this.pending;
    this.pending = [];
    const dropped = this.dropped;
    this.dropped = 0;
    this.lastSendMs = Date.now();
    const note =
      dropped > 0 ? `\n(${dropped} earlier event${dropped === 1 ? "" : "s"} dropped)` : "";
    this.send(`${lines.join("\n")}${note}`);
  }
}

/** Turn the event stream into the lines the session should hear. Only the
 * events an agent can act on pass: installed saves, refused saves, and the
 * set ending. Narration stays in `rustel_status`'s ring. */
function feedLines(
  event: RustelEvent,
  activeIndexAtStart: number,
): string[] {
  if (event.kind === "score_active" && event.index > activeIndexAtStart) {
    const source =
      event.source.length > FEED_SOURCE_LIMIT
        ? `${event.source.slice(0, FEED_SOURCE_LIMIT)}…[truncated]`
        : event.source;
    return [
      `rustel: save ${event.index} installed and playing:\n${source}`,
    ];
  }
  if (event.kind === "narration" && event.text.startsWith("Update failed for ")) {
    const rest = event.text.slice("Update failed for ".length);
    const colon = rest.indexOf(": ");
    const reason = colon === -1 ? "the score was rejected" : rest.slice(colon + 2);
    return [
      `rustel: a save was refused and the last good score keeps playing - ${reason}`,
    ];
  }
  if (event.kind === "reload" && event.status === "rejected") {
    return [
      `rustel: a save was refused and the last good score keeps playing - ${
        event.message ?? event.errorKind ?? "the score was rejected"
      }`,
    ];
  }
  return [];
}

function bounded(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…[truncated]`;
}

function renderStatus(status: RustelStatus): string {
  const lines: string[] = [];
  if (status.running) {
    lines.push(`running: yes (pid ${status.pid})`);
  } else if (status.exit !== null) {
    lines.push(
      `running: no (exited with code ${status.exit.code}, signal ${status.exit.signal})`,
    );
  } else {
    lines.push("running: no (no set was started)");
  }
  lines.push(`set: ${status.setPath ?? "-"}`);
  lines.push(`score: ${status.scorePath ?? "-"}`);
  lines.push(`binary: ${status.binary ?? "-"}`);
  lines.push(
    `generation: ${
      status.generation === null
        ? "- (the stream these flags produce does not carry one)"
        : status.generation
    }`,
  );
  if (status.active !== null) {
    lines.push(
      `save ${status.active.index}${
        status.active.of !== undefined ? ` of ${status.active.of}` : ""
      } is sounding (at ${status.active.at}s):`,
    );
    lines.push(status.active.decodeError ?? bounded(status.active.source, 8_000));
  } else {
    lines.push("save: none has been announced yet");
  }
  const errors = status.recentErrors;
  if (errors.length > 0) {
    lines.push("recent errors:");
    for (const error of errors) {
      lines.push(`  - [${error.kind}] ${error.message}`);
    }
  }
  lines.push(`recent events (${status.events.length} held):`);
  for (const entry of status.events) {
    lines.push(`  [${(entry.ms / 1000).toFixed(1)}s] ${describeEvent(entry.event)}`);
  }
  return lines.join("\n");
}

function describeEvent(event: RustelEvent): string {
  switch (event.kind) {
    case "score_active":
      return `score_active: save ${event.index}${
        event.of !== undefined ? ` of ${event.of}` : ""
      } (${event.lines ?? event.source.split("\n").filter((line) => line.trim() !== "").length} lines)`;
    case "live_error":
      return `live_error: [${event.errorKind}] ${event.message}`;
    case "reload":
      return `reload: ${event.status} ${event.path}${
        event.message !== undefined ? ` - ${event.message}` : ""
      }`;
    case "live":
      return `live: ${event.status}`;
    case "narration":
      return `narration: ${event.text}`;
  }
}

function renderUpdate(outcome: UpdateOutcome): string {
  switch (outcome.outcome) {
    case "installed":
      return `save ${outcome.index} is playing:\n${outcome.source}`;
    case "rejected":
      return `the score was refused and the last good score keeps playing - ${outcome.reason}`;
    case "unknown":
      return `written; ${outcome.note}`;
  }
}

function renderStop(outcome: StopOutcome): string {
  switch (outcome.outcome) {
    case "not-running":
      return "no set was running";
    case "already-exited":
      return `the set had already exited (code ${outcome.code}, signal ${outcome.signal})`;
    case "stopped":
      return `stopped by one SIGINT (code ${outcome.code}, signal ${outcome.signal})`;
    case "quit":
      return `stopped by a second SIGINT (code ${outcome.code}, signal ${outcome.signal})`;
    case "killed":
      return `would not stop; killed (code ${outcome.code}, signal ${outcome.signal})`;
  }
}

/** Tool parameter schemas as plain JSON Schema. Pi validates tool arguments
 * against JSON Schema whatever built it, so the extension needs no schema
 * package of its own. */
const START_PARAMS = {
  type: "object",
  properties: {
    set: {
      type: "string",
      description:
        "A set folder (its .strudel files are scenes, complete scores; the first plays) or a single .strudel/.rustel score file (that file plays)",
    },
    binary: {
      type: "string",
      description: "rustel binary to run; default `rustel` from PATH",
    },
    output: {
      type: "string",
      description:
        "Audio output device name, or `silent` to run with no audio hardware; omit for the default device",
    },
    allowLocalSamples: {
      type: "array",
      items: { type: "string" },
      description:
        "Folders a score's samples('local:...') may read once granted; each becomes one --allow-local-samples grant. A score cannot read the filesystem on its own, so a local bank needs the grant here. Paths resolve against the working directory",
    },
    prebake: {
      type: "string",
      description:
        "Setup script run before the score on the same heap, where sample banks may be declared with samples('local:pack'). Paths resolve against the working directory",
    },
    sampleRoots: {
      type: "array",
      items: { type: "string" },
      description:
        "Folders to scan for sample banks (a bank is a folder of audio files a score names by pack). The extension writes a prebake naming each pack folder and grants every root, so a score plays those banks with no samples() call of its own. Packs above the engine's 2047-file per-source ceiling are skipped and reported",
    },
    samplePacks: {
      type: "array",
      items: { type: "string" },
      description:
        "With sampleRoots: only these pack folder names are registered, in this order",
    },
  },
  required: ["set"],
  additionalProperties: false,
} as const;

const CHECK_PARAMS = {
  type: "object",
  properties: {
    source: {
      type: "string",
      description:
        "Score source to lint; it is written to a temporary file, so no set's score is created or touched",
    },
    path: {
      type: "string",
      description: "Path of a score file to lint, instead of source; the file is read, never written",
    },
    binary: {
      type: "string",
      description: "rustel binary to run; default `rustel` from PATH",
    },
    allowLocalSamples: {
      type: "string",
      description:
        "One folder a grant lets the score's samples('local:...') read; `rustel check` takes a single --allow-local-samples root, and without it a local bank is reported as refused",
    },
  },
  additionalProperties: false,
} as const;

const UPDATE_PARAMS = {
  type: "object",
  properties: {
    source: {
      type: "string",
      description:
        "The full score source to write; a broken score is refused by the engine's lint gate and the last good score keeps playing",
    },
  },
  required: ["source"],
  additionalProperties: false,
} as const;

const NO_PARAMS = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

/** What `rustel_status` says before any set ran: the entry path, that the
 * extension is loaded, and where the language is documented. */
const IDLE_STATUS = [
  "no set has run in this session; the pi-rustel extension is loaded.",
  "Start one with rustel_start: `set` is a set folder (its .strudel files are scenes, the first plays) or a single .strudel/.rustel score file.",
  "`rustel doc <name>` is the reference for any name a score uses; `rustel reference --llm` covers the whole language.",
].join("\n");

/** The sentence a scan's report turns into, for a tool result line. */
function describeSamples(report: SampleReport | null): string {
  if (report === null) {
    return "";
  }
  const parts = [
    `sample banks: ${report.packs.length} registered${report.packs.length > 0 ? ` (${report.packs.join(", ")})` : ""}`,
  ];
  if (report.skipped.length > 0) {
    parts.push(
      `skipped ${report.skipped
        .map((pack) => `${pack.name} (${pack.files} files, over the 2047-file limit)`)
        .join(", ")}`,
    );
  }
  if (report.symlinkedDirectories > 0) {
    parts.push(`${report.symlinkedDirectories} symlinked folder(s) not followed`);
  }
  return `\n${parts.join("; ")}`;
}

/** A leading `@` marks a path the caller means literally, not a mention. */
function stripAt(raw: string): string {
  return raw.startsWith("@") ? raw.slice(1) : raw;
}

/** Expand a leading `~` to the home directory. Callers write `~/sets/house`
 * and `path.resolve` would otherwise take the tilde as a folder name. */
function expandHome(rawPath: string): string {
  if (rawPath === "~") {
    return homedir();
  }
  return rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : rawPath;
}

/** A path argument: without its `@`, with `~` expanded, resolved against the
 * session's working directory. */
function resolvePath(cwd: string | undefined, rawPath: string): string {
  return resolve(cwd ?? process.cwd(), expandHome(stripAt(rawPath)));
}

/** A binary argument: `~` expanded and `@` stripped, but never resolved, so a
 * bare `rustel` stays a PATH lookup. */
function binaryPath(raw: string | undefined): string | undefined {
  return raw === undefined ? undefined : expandHome(stripAt(raw));
}

export default function rustelExtension(pi: ExtensionAPI): void {
  // One rustel child per extension instance at most. The factory starts
  // nothing; the child exists only between rustel_start and its stop, or
  // the session's end.
  let live: RustelProcess | null = null;
  let feed: SessionFeed | null = null;
  let uiNotify: ((message: string) => void) | null = null;
  let openingIndex = 1;

  const pushToSession = (text: string): void => {
    // A context message with no triggered turn: while the agent runs it is
    // delivered after the current turn, and while idle it waits in the
    // session for the next turn. Either way the agent hears what happened
    // without being woken, and rustel_status says the same on demand.
    pi.sendMessage(
      { customType: "rustel-event", content: text, display: true },
      { triggerTurn: false },
    );
    try {
      uiNotify?.(text);
    } catch {
      // A dead session UI is not the set's problem.
    }
  };

  const startFeed = (): void => {
    feed = new SessionFeed(pushToSession);
  };

  const ensureNotRunning = (): { isError: true; text: string } | null => {
    if (live !== null && live.running) {
      return {
        isError: true,
        text: `a set is already running; use rustel_status to see it and rustel_stop before starting another`,
      };
    }
    return null;
  };

  pi.on("session_start", (_event, ctx) => {
    uiNotify = ctx.hasUI
      ? (message: string) => ctx.ui.notify(message, "info")
      : null;
  });

  // A section of the system prompt, not a message: Pi keeps the sections in
  // the transcript, diffs them against what the model already has, and
  // patches only the changed one - so the crib costs nothing after its first
  // run. A returned message would be appended to the transcript every run.
  pi.on("before_agent_start", (event) => {
    const options = event.systemPromptOptions;
    if (options === undefined) {
      return;
    }
    options.sections = { ...options.sections, [CRIB_TAG]: CRIB };
  });

  // Idempotent: stop() reports "not-running" when there is nothing to stop.
  pi.on("session_shutdown", async () => {
    await live?.stop();
    feed?.flush();
    feed = null;
    uiNotify = null;
  });

  pi.registerTool({
    name: "rustel_start",
    // The six tools share one rustel child and the session's single
    // `live`, so they must run one at a time; pi's default is parallel
    // execution, which would let two starts race past `ensureNotRunning`
    // and orphan the first child.
    executionMode: "sequential",
    label: "Play a Rustel set",
    description:
      "Play a Rustel set live: spawns `rustel play <score> --watch --score-events --no-save-session` (plus `--output`, `--allow-local-samples` and `--prebake` when you pass them) on a set folder (a folder of songs whose .strudel files are scenes, each a complete score; the first plays) or on a single score file, so later rustel_update saves reload the sounding score without restarting audio. Resolves when the opening scene is sounding.",
    promptSnippet:
      "Play a Rustel set live and follow score edits with rustel_update",
    promptGuidelines: [
      "Use rustel_start to play a Rustel set - a set folder (its .strudel files are scenes, complete scores; the first plays) or a single score file - then rustel_update to rewrite the sounding score; do not spawn rustel through bash when these tools are available.",
      "Reach for rustel_check to lint a score before starting a set, and for `rustel doc <name>` when a score uses a name you do not know.",
    ],
    parameters: START_PARAMS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const busy = ensureNotRunning();
      if (busy !== null) {
        return {
          content: [{ type: "text", text: busy.text }],
          details: { outcome: "already-running" },
          isError: true,
        };
      }
      const setPath = resolvePath(ctx?.cwd, params.set);
      const cwd = ctx?.cwd ?? process.cwd();
      const resolveAll = (paths: string[] | undefined): string[] =>
        (paths ?? []).map((path: string) => resolvePath(cwd, path));
      const set = new RustelProcess();
      try {
        await set.start(setPath, {
          binary: binaryPath(params.binary),
          output: params.output,
          allowLocalSamples: resolveAll(params.allowLocalSamples),
          prebake: params.prebake === undefined ? undefined : resolvePath(cwd, params.prebake),
          sampleRoots: resolveAll(params.sampleRoots),
          samplePacks: params.samplePacks,
        });
      } catch (error) {
        return {
          content: [{ type: "text", text: String(error) }],
          details: { outcome: "start-failed" },
          isError: true,
        };
      }
      // The session can end while the opening score is still awaited -
      // then session_shutdown has already run with `live` still null and
      // nothing else would stop this child - so an aborted start stops
      // itself and never installs the set.
      if (signal?.aborted) {
        await set.stop();
        return {
          content: [
            {
              type: "text",
              text: "the session ended while the set was starting; the set was stopped",
            },
          ],
          details: { outcome: "start-aborted" },
          isError: true,
        };
      }
      live = set;
      startFeed();
      openingIndex = set.status().active?.index ?? 1;
      set.onEvent = (event) => {
        for (const line of feedLines(event, openingIndex)) {
          feed?.offer(line);
        }
      };
      set.onExit = (exit) => {
        feed?.offer(
          `rustel: the set ended (code ${exit.code}, signal ${exit.signal})`,
        );
        feed?.flush();
      };
      const status = set.status();
      const first =
        status.active?.decodeError === undefined
          ? `save ${status.active?.index} is sounding:\n${status.active?.source}`
          : `save ${status.active?.index} is sounding, but its source could not be decoded (${status.active?.decodeError})`;
      const playing =
        status.scorePath === status.setPath
          ? `playing the score file ${status.scorePath}`
          : `playing ${status.scorePath} from set ${status.setPath}`;
      return {
        content: [
          {
            type: "text",
            text: `${playing} (pid ${status.pid}).\n${first}${describeSamples(set.sampleReport())}`,
          },
        ],
        details: { status, samples: set.sampleReport() },
      };
    },
  });

  pi.registerTool({
    name: "rustel_update",
    executionMode: "sequential",
    label: "Rewrite the sounding score",
    description:
      "Write a new score to the watched scene file and report the engine's verdict: the save index (each save of the watched scene is one) that is now sounding, or the refusal reason, in which case the last good score keeps playing.",
    promptSnippet: "Rewrite the sounding Rustel score and report the verdict",
    promptGuidelines: [
      "Use rustel_update with the complete new score source; a broken score is refused and the sounding score keeps playing, so fix the reported reason and try again, or lint the candidate with rustel_check first.",
    ],
    parameters: UPDATE_PARAMS,
    async execute(_toolCallId, params) {
      if (live === null || !live.running) {
        return {
          content: [{ type: "text", text: "no set is running; call rustel_start first" }],
          details: { outcome: "not-running" },
          isError: true,
        };
      }
      const outcome = await live.update(params.source);
      return {
        content: [{ type: "text", text: renderUpdate(outcome) }],
        details: { outcome },
        isError: outcome.outcome === "rejected",
      };
    },
  });

  pi.registerTool({
    name: "rustel_check",
    executionMode: "sequential",
    label: "Lint a Rustel score",
    description:
      "Lint a score with `rustel check` without touching any set: syntax, mini-notation, and the names it uses (scales, notes, chords, sounds, banks). Give source (written to a temporary file) or path (a score file, read only). Works with no set running, and a sounding set keeps playing whatever it says.",
    promptSnippet: "Lint a score without touching the sounding set",
    promptGuidelines: [
      "Use rustel_check to lint a score before rustel_update overwrites the sounding one; it needs no set running and never writes a score file.",
    ],
    parameters: CHECK_PARAMS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const source = typeof params.source === "string" ? params.source : undefined;
      const path = typeof params.path === "string" ? params.path : undefined;
      const cwd = ctx?.cwd ?? process.cwd();
      const options: CheckOptions = { binary: binaryPath(params.binary) };
      if (params.allowLocalSamples !== undefined) {
        options.allowLocalSamples = resolvePath(cwd, params.allowLocalSamples);
      }
      const lint: (() => CheckOutcome) | null =
        source !== undefined && path === undefined
          ? () => checkScoreSource(source, options)
          : path !== undefined && source === undefined
            ? () => checkScoreFile(resolvePath(cwd, path), options)
            : null;
      if (lint === null) {
        return {
          content: [
            {
              type: "text",
              text: "give exactly one of source (the score text) or path (a score file) to lint",
            },
          ],
          details: { outcome: "invalid-arguments" },
          isError: true,
        };
      }
      let outcome: CheckOutcome;
      try {
        outcome = lint();
      } catch (error) {
        return {
          content: [{ type: "text", text: String(error) }],
          details: { outcome: "check-failed" },
          isError: true,
        };
      }
      const what =
        source === undefined ? outcome.scorePath : "the given score source";
      const verdict = outcome.ok
        ? `${what} lints clean; nothing that was sounding was touched.`
        : `${what} has findings; nothing that was sounding was touched.`;
      return {
        content: [{ type: "text", text: `${verdict}\n${outcome.findings}` }],
        details: { outcome: outcome.ok ? "clean" : "findings", check: outcome },
      };
    },
  });

  pi.registerTool({
    name: "rustel_stop",
    executionMode: "sequential",
    label: "Stop the Rustel set",
    description:
      "Stop the sounding set: one SIGINT stops playback and lets the tail ring out, a second SIGINT skips the wait, and the child is killed only if it ignores both. A set left running keeps the audio output until the session ends.",
    promptSnippet: "Stop the live Rustel set started by rustel_start",
    promptGuidelines: [
      "Use rustel_stop when the change the user asked for is in and you are done with the set; a set left running keeps the audio output, and it stops only when the session ends.",
    ],
    parameters: NO_PARAMS,
    async execute() {
      const outcome = live === null ? null : await live.stop();
      feed?.flush();
      return {
        content: [
          {
            type: "text",
            text:
              outcome === null
                ? "no set was running"
                : renderStop(outcome),
          },
        ],
        details: { outcome },
      };
    },
  });

  pi.registerTool({
    name: "rustel_status",
    executionMode: "sequential",
    label: "Report the live Rustel set",
    description:
      "Report the live set: whether it runs, the sounding score (the newest save that installed) with its decoded source and save index, recent errors, and a bounded ring of recent stream events.",
    promptSnippet: "Report the live Rustel set and its recent events",
    promptGuidelines: [
      "Use rustel_status to check the set instead of polling files or processes.",
    ],
    parameters: NO_PARAMS,
    async execute() {
      const status = live === null ? null : live.status();
      return {
        content: [
          {
            type: "text",
            text:
              status === null
                ? IDLE_STATUS
                : renderStatus(status),
          },
        ],
        details: { status },
      };
    },
  });

  pi.registerTool({
    name: "rustel_samples",
    executionMode: "sequential",
    label: "Re-read the sample folders",
    description:
      "Re-scan the sampleRoots this set was started with and rewrite the prebake (the setup script run before the score) it runs, so a pack that appeared in a root becomes a bank on the playing set without stopping audio. Reports the banks registered, any pack over the engine's 2047-file per-source limit, and any symlinked folder not followed.",
    promptSnippet: "Pull newly added sample packs into the running set",
    promptGuidelines: [
      "Use rustel_samples after adding a sample pack, instead of restarting the set.",
    ],
    parameters: NO_PARAMS,
    async execute() {
      if (live === null || !live.running) {
        return {
          content: [{ type: "text", text: "no set is running; start one first" }],
          details: { outcome: "not-running" },
          isError: true,
        };
      }
      let report;
      try {
        report = live.rescanSamples();
      } catch (error) {
        return {
          content: [{ type: "text", text: String(error) }],
          details: { outcome: "rescan-failed" },
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `rescanned; the playing set re-runs its setup.${describeSamples(report)}`,
          },
        ],
        details: { samples: report },
      };
    },
  });
}
