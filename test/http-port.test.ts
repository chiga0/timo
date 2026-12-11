import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveHttpPort } from "../src/config.js";

test("Web defaults to 8790 and supports an explicit port or Unix Socket only", () => {
  assert.equal(resolveHttpPort({}), 8790);
  assert.equal(resolveHttpPort({ TIMO_HTTP_PORT: "  " }), 8790);
  assert.equal(resolveHttpPort({ TIMO_HTTP_PORT: "18790" }), 18790);
  assert.equal(resolveHttpPort({ TIMO_HTTP_PORT: "0" }), 0);
  assert.equal(resolveHttpPort({ TIMO_HTTP_PORT: "65535" }), 65535);
});

test("invalid Web ports fail explicitly instead of silently disabling Web", () => {
  for (const value of ["-1", "65536", "8790.5", "abc", "Infinity", "1e3"]) {
    assert.throws(() => resolveHttpPort({ TIMO_HTTP_PORT: value }), /TIMO_HTTP_PORT/);
  }
});
