import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { untilAborted } from "../src/abort.ts";

describe("untilAborted", () => {
  it("settles like the promise", async () => {
    const { signal } = new AbortController();
    assert.equal(await untilAborted(signal, Promise.resolve(1)), 1);
    await assert.rejects(untilAborted(signal, Promise.reject(new Error("failed"))), /failed/);
  });

  it("rejects when the signal is aborted, even if the promise has settled", async () => {
    const controller = new AbortController();
    const waiting = untilAborted(controller.signal, new Promise(() => {}));
    controller.abort(new Error("stopped"));

    await assert.rejects(waiting, /stopped/);
    await assert.rejects(untilAborted(controller.signal, Promise.resolve(1)), /stopped/);
  });
});
