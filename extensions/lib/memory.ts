import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, openSync, closeSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DIRECTORY = ".pi/feedback-memory";
const MAX_TEXT = 3500;
export type Job = { id: string; createdAt: string; complaint: string; episode: string; attempts: number; nextAttemptAt?: string };
export type Cooldown = { model: string; until: string };
export type Memory = { id: string; createdAt: string; rule: string; reason: string; evidence: string };
type SessionEntry = { type: string; message?: { role?: string; content?: unknown; toolName?: string } };

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text).join("\n");
}
function limit(s: string, max = MAX_TEXT): string { return s.length > max ? `${s.slice(0, max)}… [truncated]` : s; }

/** Only the most recent user task and its agent work on the active branch; never tool output or reasoning. */
export function episodeFromEntries(entries: SessionEntry[]): string {
  let lastUser = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.type === "message" && entries[i]?.message?.role === "user") { lastUser = i; break; }
  }
  if (lastUser < 0) return "No previous user task in the active branch.";
  const selected = entries.slice(lastUser);
  const parts: string[] = [];
  for (const entry of selected) {
    if (entry.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    if (msg.role === "user") parts.push(`Previous request: ${limit(text(msg.content), 2500)}`);
    if (msg.role === "assistant") {
      const visible = Array.isArray(msg.content)
        ? msg.content.filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string").map(c => c.text).join("\n")
        : "";
      if (visible) parts.push(`Agent: ${limit(visible, 4000)}`);
      const calls = Array.isArray(msg.content) ? msg.content.filter((c): c is { type: "toolCall"; name: string; arguments?: Record<string, unknown> } => c?.type === "toolCall") : [];
      for (const call of calls.slice(0, 15)) {
        const arg = call.arguments ?? {};
        // Paths only: command lines and tool results may contain secrets.
        const path = typeof arg.path === "string" ? limit(arg.path, 200) : "";
        parts.push(`Tool: ${limit(call.name, 60)}${path ? ` (${path})` : ""}`);
      }
    }
    if (msg.role === "toolResult" && msg.toolName) parts.push(`Tool completed: ${limit(msg.toolName, 60)}`);
  }
  return limit(parts.join("\n"), 11000);
}

export function memoryDir(root: string): string { return join(root, DIRECTORY); }
export function readMemory(root: string): Memory[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(memoryDir(root), "memory.json"), "utf8"));
    if (!Array.isArray(parsed) || !parsed.every(x => x && typeof x.id === "string" && typeof x.rule === "string" && typeof x.reason === "string" && typeof x.evidence === "string")) throw new Error("Invalid memory.json");
    return parsed as Memory[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
function atomicJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 }); renameSync(temporary, path); }
  finally { rmSync(temporary, { force: true }); }
}
export function enqueue(root: string, complaint: string, episode: string): Job {
  const dir = memoryDir(root);
  mkdirSync(join(dir, "pending"), { recursive: true, mode: 0o700 });
  const job = { id: randomUUID(), createdAt: new Date().toISOString(), complaint: limit(complaint, 4000), episode, attempts: 0 };
  atomicJson(join(dir, "pending", `${job.id}.json`), job);
  return job;
}
export function pending(root: string): string[] {
  try { return readdirSync(join(memoryDir(root), "pending")).filter(n => /^[a-f\d-]{36}\.json$/.test(n)).sort().map(n => join(memoryDir(root), "pending", n)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}
export function saveJob(path: string, job: Job): void { atomicJson(path, job); }
export function readCooldown(root: string): Cooldown | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(memoryDir(root), "cooldown.json"), "utf8"));
    if (!value || typeof value !== "object" || typeof (value as Cooldown).model !== "string" ||
        typeof (value as Cooldown).until !== "string" || !Number.isFinite(Date.parse((value as Cooldown).until))) return undefined;
    return value as Cooldown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}
export function saveCooldown(root: string, cooldown: Cooldown | undefined): void {
  const path = join(memoryDir(root), "cooldown.json");
  if (!cooldown) { rmSync(path, { force: true }); return; }
  mkdirSync(memoryDir(root), { recursive: true, mode: 0o700 });
  atomicJson(path, cooldown);
}
export function readJob(path: string): Job { return JSON.parse(readFileSync(path, "utf8")) as Job; }
export function finishJob(path: string): void { rmSync(path, { force: true }); }
export function acquireWorker(root: string): (() => void) | undefined {
  const dir = memoryDir(root); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "worker.lock");
  const create = () => { const fd = openSync(path, "wx", 0o600); try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); } };
  try { create(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      const pid = Number(readFileSync(path, "utf8"));
      let alive = false;
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); alive = true; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") alive = true; }
      }
      if (alive && Date.now() - statSync(path).mtimeMs < 5 * 60_000) return undefined;
      rmSync(path);
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    try { create(); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return undefined; throw e; }
  }
  return () => rmSync(path, { force: true });
}
export function storeMemory(root: string, proposed: { rule: string; reason: string; evidence: string }): boolean {
  const dir = memoryDir(root); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const list = readMemory(root);
  const rule = proposed.rule.trim(), reason = proposed.reason.trim(), evidence = proposed.evidence.trim();
  if (!rule || !reason || !evidence || rule.length > 500 || reason.length > 1000 || evidence.length > 1000) throw new Error("Invalid analysis fields");
  const key = (s: string) => s.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (list.some(item => key(item.rule) === key(rule))) return false;
  list.push({ id: createHash("sha256").update(key(rule)).digest("hex").slice(0, 12), createdAt: new Date().toISOString(), rule, reason, evidence });
  atomicJson(join(dir, "memory.json"), list);
  return true;
}
export function memoryPrompt(memory: Memory[]): string {
  return memory.slice(-30).map(m => `- ${m.rule}`).join("\n").slice(0, 6000);
}
