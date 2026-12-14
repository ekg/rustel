/** Unit tests for the lint's argument building. The check itself runs the
 * real binary in integration.test.ts, where it can be skipped honestly. */

import assert from "node:assert/strict";
import test from "node:test";
import { checkArgs } from "../src/core/check.ts";

test("check arguments carry the single local-sample grant it accepts", () => {
  assert.deepEqual(checkArgs("/sets/a/00.strudel"), ["check", "/sets/a/00.strudel"]);
  assert.deepEqual(
    checkArgs("/sets/a/00.strudel", { allowLocalSamples: "/kits" }),
    ["check", "/sets/a/00.strudel", "--allow-local-samples", "/kits"],
  );
});
