import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ReadLineOptions } from "node:readline";
import test, { mock } from "node:test";

const answers: (string | "cancel")[] = [];
let closed = 0, muted = false;
mock.module("node:readline", { namedExports: { createInterface: (options: ReadLineOptions) => {
  const reader = new EventEmitter();
  return Object.assign(reader, {
    close() { closed++; },
    question(_label: string, answer: (value: string) => void) {
      options.output?.write("must not reach stdout", () => { muted = true; });
      queueMicrotask(() => {
        const value = answers.shift();
        if (value === "cancel") reader.emit("SIGINT");
        else if (value !== undefined) answer(value);
        else throw new Error("Unexpected native password prompt");
      });
    },
  });
} } });
const { collectSetupPassword } = await import("../src/server/setup.ts");

test("the native hidden prompt mutes input, retries validation, and closes on success and cancellation", async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  });
  const output: string[] = [], errors: string[] = [];
  t.mock.method(process.stdout, "write", (value: string | Uint8Array) => { output.push(String(value)); return true; });
  t.mock.method(process.stderr, "write", (value: string | Uint8Array) => { errors.push(String(value)); return true; });
  answers.push("short", "fixture-password-long", "fixture-password-long");
  assert.equal(await collectSetupPassword(undefined), "fixture-password-long");
  await new Promise(setImmediate);
  assert.equal(muted, true); assert.equal(closed, 3);
  assert.match(errors.join(""), /Please try again/);
  assert.ok(!output.join("").includes("fixture-password-long"));
  assert.ok(!output.join("").includes("must not reach stdout"));
  answers.push("cancel");
  await assert.rejects(collectSetupPassword(undefined), /Setup cancelled/);
  assert.equal(closed, 4);
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
  await assert.rejects(collectSetupPassword(undefined), /interactive terminal/);
});
