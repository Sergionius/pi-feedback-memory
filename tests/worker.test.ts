import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/feedback-memory.ts";
import { acquireWorker, enqueue, pending, readJob, readMemory, saveCooldown, saveJob } from "../extensions/lib/memory.ts";

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("worker did not reach the expected state");
}

function harness(root: string, complete: (context?: any) => Promise<unknown>) {
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  const notices: string[] = [];
  const pi = {
    on: (name: string, fn: (event: any, ctx: ExtensionContext) => unknown) => { handlers.set(name, fn); },
    registerCommand: () => {},
    exec: async (_command: string, args: string[]) => ({ code: 0, stdout: args.includes("--show-toplevel") ? `${root}\n` : args.includes("--git-path") ? ".git/info/exclude\n" : "" }),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: root, hasUI: true, ui: { notify: (message: string) => { notices.push(message); } },
    sessionManager: { getBranch: () => [] },
    modelRegistry: { find: () => ({ id: "model" }), complete: (_model: unknown, context: unknown) => complete(context) },
  } as unknown as ExtensionContext;
  extension(pi);
  return { fire: (name: string, event: object = {}) => handlers.get(name)?.(event, ctx), notices };
}

test("quota keeps accumulated jobs until the model recovers, including legacy exhausted jobs", async () => {
  const root = mkdtempSync(join(tmpdir(), "feedback-worker-"));
  const fetchBefore = globalThis.fetch;
  const tokenBefore = process.env.JEV_TOKEN, modelBefore = process.env.PI_COMMIT_MODEL;
  process.env.JEV_TOKEN = "test";
  process.env.PI_COMMIT_MODEL = "provider/model";
  globalThis.fetch = (async () => new Response(JSON.stringify({ answers: { dissatisfaction: { noul: 0.9 } } }))) as typeof fetch;
  let limited = true;
  let calls = 0;
  const app = harness(root, async (context) => {
    calls++;
    if (limited) return { stopReason: "error", errorMessage: "HTTP 429: quota exceeded", content: [] };
    const complaint = JSON.parse(context.messages[0].content[0].text).complaint as string;
    const result = complaint === "complaint" ? { action: "save", rule: "Keep corrections", reason: "complaint", evidence: "complaint" } : { action: "skip" };
    return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  try {
    await app.fire("session_start");
    const first = enqueue(root, "complaint", "previous work");
    const old = enqueue(root, "complaint", "previous work");
    const oldPath = pending(root).find(path => readJob(path).id === old.id)!;
    saveJob(oldPath, { ...old, attempts: 3 });
    app.fire("input", { text: "a new message", source: "interactive" });
    await until(() => app.notices.length > 0);
    assert.ok(app.notices.some(x => x.includes("limit;")), app.notices.join(" | "));
    assert.equal(readJob(pending(root).find(path => readJob(path).id === first.id)!).attempts, 0);
    assert.equal(pending(root).length, 3);
    assert.equal(calls, 1);
    app.fire("input", { text: "another message", source: "interactive" });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(calls, 1, "no requests during cooldown");
    assert.equal(app.notices.filter(x => x.includes("limit;")).length, 1);
    limited = false;
    saveCooldown(root, undefined);
    for (const path of pending(root)) saveJob(path, { ...readJob(path), nextAttemptAt: new Date(0).toISOString() });
    app.fire("input", { text: "wake", source: "interactive" });
    await until(() => pending(root).length === 0);
    assert.equal(readMemory(root).length, 1);
    assert.ok(calls >= 3);
  } finally {
    app.fire("session_shutdown");
    globalThis.fetch = fetchBefore;
    if (tokenBefore === undefined) delete process.env.JEV_TOKEN; else process.env.JEV_TOKEN = tokenBefore;
    if (modelBefore === undefined) delete process.env.PI_COMMIT_MODEL; else process.env.PI_COMMIT_MODEL = modelBefore;
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid evidence is retained and retried without claiming a quota error", async () => {
  const root = mkdtempSync(join(tmpdir(), "feedback-evidence-"));
  const fetchBefore = globalThis.fetch;
  const tokenBefore = process.env.JEV_TOKEN, modelBefore = process.env.PI_COMMIT_MODEL;
  process.env.JEV_TOKEN = "test";
  process.env.PI_COMMIT_MODEL = "provider/model";
  globalThis.fetch = (async () => new Response(JSON.stringify({ answers: { dissatisfaction: { noul: 0.9 } } }))) as typeof fetch;
  let evidence = "invented quote";
  const app = harness(root, async () => ({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ action: "save", rule: "Keep corrections", reason: "reason", evidence }) }] }));
  try {
    await app.fire("session_start");
    enqueue(root, "real complaint", "episode");
    app.fire("input", { text: "trigger", source: "interactive" });
    await until(() => app.notices.some(x => x.includes("not a quote")));
    assert.equal(readMemory(root).length, 0);
    assert.ok(pending(root).length > 0);
    assert.ok(pending(root).some(path => readJob(path).attempts === 1));
    assert.equal(app.notices.some(x => x.includes("limit;")), false);
    evidence = "real complaint";
    for (const path of pending(root)) saveJob(path, { ...readJob(path), nextAttemptAt: new Date(0).toISOString() });
    app.fire("input", { text: "wake", source: "interactive" });
    await until(() => readMemory(root).length === 1);
  } finally {
    app.fire("session_shutdown");
    globalThis.fetch = fetchBefore;
    if (tokenBefore === undefined) delete process.env.JEV_TOKEN; else process.env.JEV_TOKEN = tokenBefore;
    if (modelBefore === undefined) delete process.env.PI_COMMIT_MODEL; else process.env.PI_COMMIT_MODEL = modelBefore;
    rmSync(root, { recursive: true, force: true });
  }
});

test("evidence differing only in whitespace (terminal line wrap) is accepted", async () => {
  const root = mkdtempSync(join(tmpdir(), "feedback-wrap-"));
  const fetchBefore = globalThis.fetch;
  const tokenBefore = process.env.JEV_TOKEN, modelBefore = process.env.PI_COMMIT_MODEL;
  process.env.JEV_TOKEN = "test";
  process.env.PI_COMMIT_MODEL = "provider/model";
  globalThis.fetch = (async () => new Response(JSON.stringify({ answers: { dissatisfaction: { noul: 0.9 } } }))) as typeof fetch;
  // The stored complaint contains a hard newline mid-sentence; the model quotes it with a space.
  const complaint = "жду отчет почему мы не до последних версий все обновили и меня не\nпосвятил, поподробней";
  const evidence = "меня не посвятил, поподробней";
  const app = harness(root, async () => ({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ action: "save", rule: "Report decisions", reason: "reason", evidence }) }] }));
  try {
    await app.fire("session_start");
    enqueue(root, complaint, "episode");
    // The input itself is enqueued; use the quote so both queued jobs validate cleanly.
    app.fire("input", { text: evidence, source: "interactive" });
    await until(() => pending(root).length === 0);
    assert.equal(readMemory(root).length, 1);
    assert.equal(app.notices.some(x => x.includes("not a quote")), false);
  } finally {
    app.fire("session_shutdown");
    globalThis.fetch = fetchBefore;
    if (tokenBefore === undefined) delete process.env.JEV_TOKEN; else process.env.JEV_TOKEN = tokenBefore;
    if (modelBefore === undefined) delete process.env.PI_COMMIT_MODEL; else process.env.PI_COMMIT_MODEL = modelBefore;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a second session holding the worker lock does not spin", async () => {
  const root = mkdtempSync(join(tmpdir(), "feedback-lock-"));
  const app = harness(root, async () => { throw new Error("should not analyze"); });
  let release: (() => void) | undefined;
  try {
    await app.fire("session_start");
    enqueue(root, "complaint", "episode");
    release = acquireWorker(root);
    assert.ok(release);
    app.fire("input", { text: "message", source: "interactive" });
    // A busy microtask loop would starve this timer until the test times out.
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(pending(root).length, 2);
  } finally {
    app.fire("session_shutdown");
    release?.();
    rmSync(root, { recursive: true, force: true });
  }
});
