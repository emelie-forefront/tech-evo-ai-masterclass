import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ChatCompletionAssistantMessageParam } from "openai/resources/chat/completions";
import type { Message } from "./model.ts";

// One session is one JSONL file in .sessions/, one { time, message } object per line.
export class Session {
  readonly path: string;
  readonly messages: Message[] = [];

  constructor(path: string) {
    this.path = path;
  }

  // Append-only: each message is on disk before the next request, so a crash keeps the log.
  add(message: Message): void {
    this.messages.push(message);
    appendFileSync(this.path, JSON.stringify({ time: new Date().toISOString(), message }) + "\n", "utf8");
  }
}

// `--resume <file>` continues a session log; `--resume` alone picks the newest log in `dir`.
// Returns the path of a new log when there is no --resume.
export function sessionPath(args: string[], dir: string): { path: string; resumed: boolean } {
  mkdirSync(dir, { recursive: true });
  const index = args.indexOf("--resume");
  if (index === -1) return { path: join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`), resumed: false };
  const given = args[index + 1];
  if (given && !given.startsWith("--")) return { path: resolve(given), resumed: true };
  const logs = readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort();
  if (logs.length === 0) throw new Error(`--resume: no session logs in ${dir}`);
  return { path: join(dir, logs.at(-1)!), resumed: true };
}

// The old system prompt is dropped: the caller builds a fresh one with today's date and the current AGENTS.md.
export function loadMessages(path: string): Message[] {
  const messages = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => (JSON.parse(line) as { message: Message }).message)
    .filter((message) => message.role !== "system");
  // A session that stopped mid-turn can end with tool calls that have no results. The API rejects that.
  const lastCallIndex = messages.findLastIndex((m) => m.role === "assistant" && (m.tool_calls?.length ?? 0) > 0);
  if (lastCallIndex !== -1) {
    const calls = (messages[lastCallIndex] as ChatCompletionAssistantMessageParam).tool_calls!;
    const answered = new Set(messages.slice(lastCallIndex + 1).flatMap((m) => (m.role === "tool" ? [m.tool_call_id] : [])));
    if (!calls.every((call) => answered.has(call.id))) messages.length = lastCallIndex;
  }
  return messages;
}
