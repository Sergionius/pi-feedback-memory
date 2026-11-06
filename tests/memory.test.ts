import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireWorker, enqueue, episodeFromEntries, finishJob, memoryPrompt, pending, readJob, readMemory, saveJob, storeMemory } from "../extensions/lib/memory.ts";
import { detectComplaint, parseAnalysis } from "../extensions/feedback-memory.ts";

test("episode includes last request, assistant answer and tool names but not tool output/thinking/commands", () => {
  const episode = episodeFromEntries([
    { type: "message", message: { role: "user", content: "old request" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "old answer" }] } },
    { type: "message", message: { role: "user", content: "fix button" } },
    { type: "message", message: { role: "assistant", content: [
      { type: "thinking", thinking: "private" }, { type: "text", text: "I rewrote the module" },
      { type: "toolCall", name: "bash", arguments: { command: "secret=123" } },
      { type: "toolCall", name: "edit", arguments: { path: "src/button.ts", newText: "secret content" } },
    ] } },
    { type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "secret output" }] } },
  ]);
  assert.match(episode, /fix button/);
  assert.match(episode, /I rewrote the module/);
  assert.match(episode, /src\/button.ts/);
  for (const secret of ["old request", "old answer", "private", "secret=123", "secret content", "secret output"]) assert.ok(!episode.includes(secret));
});

test("durable pending jobs and deduplicated memory", () => {
  const root = mkdtempSync(join(tmpdir(), "feedback-memory-"));
  try {
    const job = enqueue(root, "not again", "agent changed everything");
    assert.equal(pending(root).length, 1);
    const path = pending(root)[0]!;
    assert.deepEqual(readJob(path), job);
    job.attempts++;
    saveJob(path, job);
    assert.equal(readJob(path).attempts, 1);
    const release = acquireWorker(root)!;
    assert.equal(acquireWorker(root), undefined);
    release();
    assert.equal(storeMemory(root, { rule: "Make smaller patches", reason: "Too many edits", evidence: "not again" }), true);
    assert.equal(storeMemory(root, { rule: "make smaller patches!", reason: "duplicate", evidence: "not again" }), false);
    assert.match(memoryPrompt(readMemory(root)), /Make smaller patches/);
    assert.equal(readMemory(root).length, 1);
    assert.equal(JSON.parse(readFileSync(join(root, ".pi/feedback-memory/memory.json"), "utf8")).length, 1);
    finishJob(path);
    assert.equal(pending(root).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Jev detection uses the token and validates probability", async () => {
  const fake = (async (_url: string, opts: RequestInit) => {
    assert.equal((opts.headers as Record<string, string>).Authorization, "Bearer test-token");
    assert.equal(JSON.parse(opts.body as string).questions.dissatisfaction.type, "noul");
    return new Response(JSON.stringify({ answers: { dissatisfaction: { noul: 0.91 } } }), { status: 200 });
  }) as typeof fetch;
  assert.equal(await detectComplaint("not again", "test-token", fake), 0.91);
  await assert.rejects(detectComplaint("foo", "x", (async () => new Response(JSON.stringify({ answers: {} }))) as typeof fetch), /Invalid Jev/);
});

test("analysis must be valid structured JSON and can abstain", () => {
  assert.deepEqual(parseAnalysis('{"action":"skip"}'), { action: "skip" });
  assert.equal(parseAnalysis('{"action":"save","rule":"Use minimal patches","reason":"Too much changed","evidence":"again changed too much"}').rule, "Use minimal patches");
  assert.throws(() => parseAnalysis('{"action":"save","rule":"guess"}'), /Invalid model output/);
});
