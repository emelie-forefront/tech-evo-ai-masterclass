import { execSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { arch, release, type } from "node:os";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { ChatCompletionAssistantMessageParam } from "openai/resources/chat/completions";
import { sendMessages, type Message } from "./model.ts";
import { runTool, toolDefinitions } from "./tools/index.ts";
import { preview, ui } from "./ui.ts";

function environmentFacts(): string {
  let gitRepo = "no";
  try {
    gitRepo = execSync("git rev-parse --is-inside-work-tree", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() === "true" ? "yes" : "no";
  } catch {}
  const shell = process.platform === "win32" ? "cmd.exe (bash tool runs Windows commands, not Unix commands)" : "/bin/sh";
  return [
    `Date: ${new Date().toLocaleDateString("sv-SE")}`,
    `Operating system: ${type()} ${release()} (${process.platform}, ${arch()})`,
    `Shell for the bash tool: ${shell}`,
    `Working directory is a git repository: ${gitRepo}`,
  ].join("\n");
}

// AGENTS.md goes into the system prompt, so it applies to every turn and survives a resumed session.
function projectInstructions(): string {
  const path = join(process.cwd(), "AGENTS.md");
  if (!existsSync(path)) return "";
  return `
<project_instructions source="AGENTS.md">
${readFileSync(path, "utf8").trim()}
</project_instructions>
`;
}

// Skills load in steps: only name and description go in the context. The model reads SKILL.md when a task matches.
function findSkillFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return findSkillFiles(path);
    return entry.name === "SKILL.md" ? [path] : [];
  });
}

function skillsSection(): string {
  const skills = findSkillFiles(join(process.cwd(), ".agents", "skills")).flatMap((path) => {
    const frontmatter = readFileSync(path, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
    const field = (key: string) => frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
    const name = field("name");
    const description = field("description");
    if (!name || !description) {
      console.warn(`skipping ${path}: SKILL.md needs a name and a description in its frontmatter`);
      return [];
    }
    return [`- ${name}: ${description}\n  file: ${relative(process.cwd(), path).replace(/\\/g, "/")}`];
  });
  if (skills.length === 0) return "";
  return `
<skills>
A skill holds the instructions for one type of task. When a task matches the description of a skill, first read its file with the read tool, then follow it. Do not read skill files for tasks that do not match.
${skills.join("\n")}
</skills>
`;
}

const systemPrompt = `You are a coding assistant operating inside a coding agent harness. Help users inspect files, run commands, and modify code. Use the tools you are given when you need to look at or change something.

<cwd>
${process.cwd().replace(/\\/g, "/")}
</cwd>

<environment>
${environmentFacts()}
</environment>
${projectInstructions()}${skillsSection()}`;

const sessionDir = join(process.cwd(), ".sessions");
mkdirSync(sessionDir, { recursive: true });

// `--resume <file>` continues a session log; `--resume` alone picks the newest log in .sessions/.
function resumePath(): string | null {
  const args = process.argv.slice(2);
  const index = args.indexOf("--resume");
  if (index === -1) return null;
  const given = args[index + 1];
  if (given && !given.startsWith("--")) return resolve(given);
  const logs = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl")).sort();
  if (logs.length === 0) throw new Error(`--resume: no session logs in ${sessionDir}`);
  return join(sessionDir, logs.at(-1)!);
}

// The old system prompt is dropped: the fresh one has today's date and the current AGENTS.md.
function loadSession(path: string): Message[] {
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

const resumeFrom = resumePath();
const sessionLog = resumeFrom ?? join(sessionDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
const history = resumeFrom ? loadSession(resumeFrom) : [];
ui.info(`session log: ${sessionLog}`);
if (resumeFrom) ui.info(`resumed ${history.length} messages`);

const resumeNote = resumeFrom ? `
<resumed_session>
This session continues an earlier conversation from ${sessionLog.replace(/\\/g, "/")}. Files may have changed since the earlier tool results. Read a file again before you edit it or rely on its content.
</resumed_session>
` : "";

const conversation: Message[] = [];

// Append-only JSONL: each message is on disk before the next request, so a crash keeps the log.
function addMessage(message: Message): void {
  conversation.push(message);
  appendFileSync(sessionLog, JSON.stringify({ time: new Date().toISOString(), message }) + "\n", "utf8");
}

addMessage({ role: "system", content: systemPrompt + resumeNote });
conversation.push(...history);

async function runLoop(prompt: string, signal: AbortSignal): Promise<void> {
  addMessage({ role: "user", content: prompt });
  while (true) {
    const reply = await sendMessages(conversation, toolDefinitions, signal);
    if (!signal.aborted || reply.content) addMessage(reply);
    signal.throwIfAborted();

    const toolCalls = reply.tool_calls?.filter((call) => call.type === "function") ?? [];
    if (toolCalls.length === 0) break;

    for (const call of toolCalls) {
      // Every tool call needs a result, even after a stop, or the next request is rejected.
      if (signal.aborted) {
        addMessage({ role: "tool", tool_call_id: call.id, content: "error: the user stopped the turn before this tool ran" });
        continue;
      }
      ui.toolCall(call.function.name, call.function.arguments);
      const output = await runTool(call.function.name, call.function.arguments, signal);
      ui.toolResult(preview(output));
      addMessage({ role: "tool", tool_call_id: call.id, content: output });
    }
    signal.throwIfAborted();
  }
}

const input = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
input.setPrompt(ui.prompt);
let turn: AbortController | null = null;

// Ctrl+C stops the running turn. At an empty prompt it exits, like /exit and Ctrl+D.
function interrupt(): void {
  if (turn) {
    turn.abort();
    return;
  }
  input.close();
}
input.on("SIGINT", interrupt);
process.on("SIGINT", interrupt);

if (process.stdin.isTTY) ui.info("Ctrl+C stops a turn. /exit, Ctrl+D or Ctrl+C at an empty prompt exits.");
input.prompt();
for await (const line of input) {
  const prompt = line.trim();
  if (prompt === "/exit") break;
  if (prompt) {
    turn = new AbortController();
    try {
      await runLoop(prompt, turn.signal);
    } catch (error) {
      if (turn.signal.aborted) {
        process.stdout.write("\n");
        ui.error("turn stopped");
        addMessage({ role: "user", content: "[The user stopped the previous turn. Do not continue it unless the user asks.]" });
      } else {
        ui.error(`error: ${(error as Error).message}`);
      }
    } finally {
      turn = null;
    }
  }
  input.prompt();
}
input.close();
console.error(JSON.stringify(conversation));
