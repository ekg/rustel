/**
 * `rustel check`: lint one score without touching any set.
 *
 * The CLI lints a file and prints one line per finding on stdout, exiting 1
 * for syntax or value errors; a note never fails the check
 * (crates/cli/src/main.rs, `Command::Check`). A candidate `source` is
 * written to a file under the OS temp dir, because `check` reads a path and
 * the watched score of a playing set must never be written.
 *
 * No pi imports, like the rest of ./: another host could lift this too.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCENE_EXTENSION } from "./rustel.ts";

/** How long one lint may take before it is killed. The CLI itself waits up
 * to 5 s per sample manifest, so this is generous but finite. */
const CHECK_TIMEOUT_MS = 30_000;

export type CheckOptions = {
  /** The rustel binary to run; the default is `rustel` from PATH. */
  binary?: string;
  /** One folder `samples('local:...')` may read. `check` takes a single
   * `--allow-local-samples` root, so a score that names a local bank is
   * refused without it - the finding says exactly that. */
  allowLocalSamples?: string;
};

export type CheckOutcome = {
  /** True when the score lints and evaluates; notes alone still pass. */
  ok: boolean;
  /** The CLI's findings as it printed them, one per line. */
  findings: string;
  /** The file that was linted: the caller's path, or the temp candidate. */
  scorePath: string;
};

/** The arguments of one lint. Pure, so a test can assert them. */
export function checkArgs(scorePath: string, options: CheckOptions = {}): string[] {
  const args = ["check", scorePath];
  if (options.allowLocalSamples !== undefined) {
    args.push("--allow-local-samples", options.allowLocalSamples);
  }
  return args;
}

/** Lint one score file. The file is read, never written. */
export function checkScoreFile(
  scorePath: string,
  options: CheckOptions = {},
): CheckOutcome {
  return runCheck(scorePath, options);
}

/** Lint score source by writing it to a temp file in the OS temp dir. The
 * candidate is removed again, so no set's score is created or touched. */
export function checkScoreSource(
  source: string,
  options: CheckOptions = {},
): CheckOutcome {
  const dir = mkdtempSync(join(tmpdir(), "pi-rustel-check-"));
  try {
    const candidate = join(dir, `candidate.${SCENE_EXTENSION}`);
    writeFileSync(candidate, source);
    return runCheck(candidate, options);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCheck(scorePath: string, options: CheckOptions): CheckOutcome {
  const binary = options.binary ?? "rustel";
  const result = spawnSync(binary, checkArgs(scorePath, options), {
    encoding: "utf8",
    // The tool runs on the session's thread while a set may be playing, so a
    // lint that hangs (a slow sample manifest fetch takes up to 5 s by
    // itself) must give up rather than stall the stream reader.
    timeout: CHECK_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    throw new Error(
      code === "ENOENT"
        ? `the rustel binary could not run: ${binary} was not found on PATH; install rustel or pass binary`
        : code === "ETIMEDOUT"
          ? `the lint did not finish in ${CHECK_TIMEOUT_MS / 1_000} s: ${binary} check ${scorePath}`
          : `the rustel binary could not run: ${binary} (${result.error.message})`,
    );
  }
  const stdout = (result.stdout ?? "").trim();
  const stderr = (result.stderr ?? "").trim();
  // Findings are stdout; stderr carries the CLI's one-line "check found
  // issues" summary, which only repeats what the findings already say.
  return {
    ok: result.status === 0,
    findings: stdout !== "" ? stdout : stderr,
    scorePath,
  };
}
