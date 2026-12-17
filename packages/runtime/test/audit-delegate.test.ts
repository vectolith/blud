import assert from "node:assert/strict";
import test from "node:test";
import { parseDelegateTasks } from "../src/delegate.js";

test("delegate tasks/context are length-capped", () => {
  assert.throws(
    () => parseDelegateTasks({ tasks: ["x".repeat(8001)] }),
    /too long/
  );
  assert.throws(
    () => parseDelegateTasks({ tasks: [{ task: "ok", context: "x".repeat(16001) }] }),
    /context too long/
  );
  assert.equal(parseDelegateTasks({ tasks: ["x".repeat(8000)] }).length, 1);
});
