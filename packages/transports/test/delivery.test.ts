import assert from "node:assert/strict";
import { test } from "node:test";

import { splitMessage } from "@blud/transports/slack-delivery.js";

const FENCE = String.fromCharCode(96).repeat(3);

test("a short message is one chunk and empty text is none", () => {
  assert.deepEqual(splitMessage("hi"), ["hi"]);
  assert.deepEqual(splitMessage("   "), []);
});

test("splitMessage keeps chunks under the limit and prefers paragraph breaks", () => {
  const paragraph = "a".repeat(120);
  const text = [paragraph, paragraph, paragraph].join("\n\n");
  const chunks = splitMessage(text, 200);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) assert.ok(chunk.length <= 200, "chunk of " + chunk.length);
  assert.equal(chunks.join("").replace(/\s+/g, ""), text.replace(/\s+/g, ""));
});

test("splitMessage closes and reopens a fence it has to break", () => {
  const body = Array.from({ length: 40 }, (_, i) => "line " + i + " of code").join("\n");
  const text = "Here:\n" + FENCE + "js\n" + body + "\n" + FENCE + "\nDone.";
  const chunks = splitMessage(text, 240);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    const count = (chunk.match(new RegExp(FENCE, "g")) ?? []).length;
    assert.equal(count % 2, 0, "unbalanced fence in chunk");
  }
});
