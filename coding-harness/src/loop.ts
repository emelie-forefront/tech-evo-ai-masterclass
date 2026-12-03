import { exec, execSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { arch, release, type } from "node:os";
import { dirname, join } from "node:path";

interface Message {
  role: "system" | "user" | "assistant";
  content: string;
}

async function sendMessages(conversation: Message[]) {
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env["OPENROUTER_API_KEY"]!}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "deepseek/deepseek-v4-flash",
      max_tokens: 4000,
      // Some providers put the whole answer in `reasoning` and leave `content` empty.
      reasoning: { enabled: false },
      messages: conversation,
    }),
  });
  const data = await response.json()
  if (!response.ok || !data.choices) {
    throw new Error(`OpenRouter request failed (${response.status}): ${data.error?.message ?? JSON.stringify(data)}`);
  }
  return data.choices[0].message.content ?? "";
}

const tools: Record<string, (input: any) => Promise<string>> = {
  read: ({ path }) => readFile(path, "utf8"),
  write: async ({ path, content }) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
    return `write: wrote ${content.length} bytes to ${path}`;
  },
  edit: async ({ path, oldText, newText }) => {
    const content = await readFile(path, "utf8");
    await writeFile(path, content.replace(oldText, newText), "utf8");
    return `edit: updated ${path}`;
  },
  bash: ({ command }) => new Promise((resolve) => {
    exec(command, (_error, stdout, stderr) => {
      resolve(`${stdout}${stderr}`.trim() || "(no output)");
    });
  }),
};

function extractToolCall(text: string): (() => Promise<string>) | null {
  for (const line of text.split("\n")) {
    const match = line.trim().match(/^tool:\s*(\w+)\((.*)\)$/);
    if (!match) continue;
    const name = match[1]!;
    const args = match[2]!;
    return () => runTool(name, args);
  }
  return null;
}

// Every failure becomes text for the model, so it can correct itself instead of the harness crashing.
async function runTool(name: string, args: string): Promise<string> {
  const tool = tools[name];
  if (!tool) return `error: unknown tool "${name}". Available tools: ${Object.keys(tools).join(", ")}`;
  let input: unknown;
  try {
    input = JSON.parse(args);
  } catch (error) {
    return `error: arguments for ${name} are not valid JSON (${(error as Error).message}). Send compact single-line JSON.`;
  }
  try {
    return await tool(input);
  } catch (error) {
    return `error: ${name} failed: ${(error as Error).message}`;
  }
}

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

const systemPrompt = `You are a coding assistant operating inside a coding agent harness. Help users inspect files, run commands, and modify code.
<tools>
- read: Read a file's contents. Arguments: { "path": string }.
- write: Create or overwrite a file. Arguments: { "path": string, "content": string }.
- edit: Replace exact text in a file. oldText must appear exactly once. Arguments: { "path": string, "oldText": string, "newText": string }.
- bash: Run a shell command. Arguments: { "command": string, "timeout"?: number (ms) }.

When you want to use a tool, reply with exactly one line in the format:
tool: NAME({"arg": "value"})
Use compact single-line JSON with double quotes. After you receive a tool_result(...) message, continue the task. If no tool is needed, just respond normally with your answer.
</tools>

<cwd>
${process.cwd().replace(/\\/g, "/")}
</cwd>

<environment>
${environmentFacts()}
</environment>
${projectInstructions()}`;

const sessionDir = join(process.cwd(), ".sessions");
mkdirSync(sessionDir, { recursive: true });
const sessionLog = join(sessionDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
console.log(`session log: ${sessionLog}`);

const conversation: Message[] = [];

// Append-only JSONL: each message is on disk before the next request, so a crash keeps the log.
function addMessage(message: Message): void {
  conversation.push(message);
  appendFileSync(sessionLog, JSON.stringify({ time: new Date().toISOString(), message }) + "\n", "utf8");
}

addMessage({ role: "system", content: systemPrompt });

function preview(text: string, maxLines = 10, maxChars = 800): string {
  const lines = text.split("\n");
  let shown = lines.slice(0, maxLines).join("\n");
  if (shown.length > maxChars) shown = shown.slice(0, maxChars);
  const hidden = text.length - shown.length;
  return hidden > 0 ? `${shown}\n… (${hidden} more characters in the session log)` : shown;
}

async function runLoop(prompt: string): Promise<void> {
  addMessage({ role: "user", content: prompt });
  while (true) {
    const reply = await sendMessages(conversation);
    addMessage({ role: "assistant", content: reply });
    console.log(reply)

    const toolCall = extractToolCall(reply);
    if (toolCall === null) break;

    const output = await toolCall();
    console.log(preview(output));
    addMessage({ role: "user", content: `tool_result(${JSON.stringify(output)})` });
  }
}

process.stdin.setEncoding("utf8");
process.stdout.write("> ");
for await (const chunk of process.stdin as AsyncIterable<string>) {
  const prompt = chunk.trim();
  if (prompt) {
    try {
      await runLoop(prompt);
    } catch (error) {
      console.error(`error: ${(error as Error).message}`);
    }
  }
  process.stdout.write("> ");
}
console.error(JSON.stringify(conversation));
