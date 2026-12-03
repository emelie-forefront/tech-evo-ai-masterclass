import { exec, execSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { arch, release, type } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { styleText } from "node:util";
import OpenAI from "openai";
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionFunctionTool,
  ChatCompletionMessageFunctionToolCall,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";

type Message = ChatCompletionMessageParam;
type AssistantMessage = ChatCompletionAssistantMessageParam & { reasoning?: string };

const client = new OpenAI({
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env["OPENROUTER_API_KEY"] ?? "",
});

// styleText only adds colors when stdout is a terminal, so piped output and logs stay plain.
const ui = {
  prompt: styleText(["bold", "green"], "> "),
  info: (text: string) => console.log(styleText("dim", text)),
  error: (text: string) => console.log(styleText("red", text)),
  toolCall: (name: string, args: string) => console.log(styleText("yellow", `● ${name}`) + styleText("dim", ` ${args}`)),
  toolResult: (text: string) => console.log(text.split("\n").map((line) => styleText("gray", `  │ ${line}`)).join("\n")),
};

// Streams the reply: text is printed as it arrives, tool call arguments are collected until the stream ends.
async function sendMessages(conversation: Message[], signal: AbortSignal): Promise<AssistantMessage> {
  const stream = await client.chat.completions.create({
    model: "deepseek/deepseek-v4-flash",
    max_tokens: 4000,
    // OpenRouter extension, not in the SDK types. Some providers put the whole answer in
    // `reasoning` and leave `content` empty.
    ...{ reasoning: { enabled: false } },
    messages: conversation,
    tools: toolDefinitions,
    stream: true,
  }, { signal });

  let content = "";
  let reasoning = "";
  const toolCalls: ChatCompletionMessageFunctionToolCall[] = [];
  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta as (typeof chunk.choices)[number]["delta"] & { reasoning?: string } | undefined;
    if (!delta) continue;
    if (delta.reasoning) reasoning += delta.reasoning;
    if (delta.content) {
      // Skip the blank lines some models send before the text.
      const text = content.trim() ? delta.content : delta.content.trimStart();
      process.stdout.write(text);
      content += delta.content;
    }
    for (const part of delta.tool_calls ?? []) {
      const call = (toolCalls[part.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
      if (part.id) call.id = part.id;
      if (part.function?.name) call.function.name += part.function.name;
      if (part.function?.arguments) call.function.arguments += part.function.arguments;
    }
  }
  if (content.trim()) process.stdout.write("\n");

  // The SDK ends the stream quietly on abort. Keep the partial text, drop the half-received tool calls.
  if (signal.aborted) return { role: "assistant", content: content || null };

  // Without tool calls an assistant message needs content, so an empty reply is stored as "".
  const message: AssistantMessage = { role: "assistant", content: content || (toolCalls.length > 0 ? null : "") };
  if (reasoning) message.reasoning = reasoning;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  return message;
}

interface Tool {
  description: string;
  parameters: Record<string, unknown>;
  run: (input: any, signal: AbortSignal) => Promise<string>;
}

function schema(properties: Record<string, { type: string; description: string }>, required: string[]) {
  return { type: "object", properties, required, additionalProperties: false };
}

// Hard rule in the harness, not in the prompt: the model cannot talk its way past it.
// Resolves `..` and symlinks before it compares paths. lstat also finds dangling symlinks, which
// realpath then rejects, so a link cannot point a write outside the working directory.
function outsideWorkdir(path: string): string | null {
  const workdir = realpathSync(process.cwd());
  const exists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
  let existing = resolve(path);
  const rest: string[] = [];
  while (!exists(existing)) {
    rest.unshift(basename(existing));
    const parent = dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const target = join(realpathSync(existing), ...rest);
  const rel = relative(workdir, target);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return null;
  return `refused: ${target} is outside the working directory ${workdir}. This harness only changes files inside the working directory.`;
}

const tools: Record<string, Tool> = {
  read: {
    description: "Read a file's contents.",
    parameters: schema({ path: { type: "string", description: "Path of the file, relative to the working directory or absolute." } }, ["path"]),
    run: ({ path }) => readFile(path, "utf8"),
  },
  write: {
    description: "Create or overwrite a file. Creates missing parent folders.",
    parameters: schema({
      path: { type: "string", description: "Path of the file." },
      content: { type: "string", description: "The full new content of the file." },
    }, ["path", "content"]),
    run: async ({ path, content }) => {
      const refusal = outsideWorkdir(path);
      if (refusal) return refusal;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, "utf8");
      return `write: wrote ${content.length} bytes to ${path}`;
    },
  },
  edit: {
    description: "Replace exact text in a file. oldText must appear exactly once.",
    parameters: schema({
      path: { type: "string", description: "Path of the file." },
      oldText: { type: "string", description: "The exact text to replace." },
      newText: { type: "string", description: "The replacement text." },
    }, ["path", "oldText", "newText"]),
    run: async ({ path, oldText, newText }) => {
      const refusal = outsideWorkdir(path);
      if (refusal) return refusal;
      const content = await readFile(path, "utf8");
      if (!oldText) return "error: oldText must not be empty";
      const count = content.split(oldText).length - 1;
      if (count === 0) return `error: oldText was not found in ${path}. Read the file again and copy the exact text.`;
      if (count > 1) return `error: oldText appears ${count} times in ${path}. It must appear exactly once; add more surrounding text to make it unique.`;
      const index = content.indexOf(oldText);
      // Slicing instead of String.replace keeps `$&`, `$$` and similar in newText literal.
      await writeFile(path, content.slice(0, index) + newText + content.slice(index + oldText.length), "utf8");
      return `edit: updated ${path}`;
    },
  },
  bash: {
    description: "Run a shell command and return its output.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to run." },
        timeout: { type: "number", description: "Timeout in milliseconds." },
      },
      required: ["command"],
      additionalProperties: false,
    },
    run: ({ command, timeout }, signal) => new Promise((resolve) => {
      exec(command, { timeout, signal }, (_error, stdout, stderr) => {
        const output = `${stdout}${stderr}`.trim() || "(no output)";
        resolve(signal.aborted ? `${output}\n(the user stopped this command)` : output);
      });
    }),
  },
  fetch_content: {
    description: "Download a web page and return it as plain text, cut to maxLength characters.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "An http or https URL." },
        maxLength: { type: "number", description: "Maximum number of characters to return. Default 20000." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    run: async ({ url, maxLength = 20000 }, signal) => {
      if (!/^https?:\/\//i.test(url)) return `error: only http and https URLs are supported: ${url}`;
      const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), headers: { "User-Agent": "coding-harness/0.1" } });
      if (!response.ok) return `error: ${url} returned HTTP ${response.status} ${response.statusText}`;
      const body = await response.text();
      const isHtml = (response.headers.get("content-type") ?? "").includes("html") || /^\s*<(!doctype|html)/i.test(body);
      const text = isHtml ? htmlToText(body) : body;
      const cut = text.length > maxLength ? `${text.slice(0, maxLength)}\n… (cut at ${maxLength} of ${text.length} characters)` : text;
      return `URL: ${response.url}\n\n${cut}`;
    },
  },
  web_search: {
    description: "Search the web. Returns a numbered list of results with a title, a URL and a short text. Use fetch_content to read a result in full. When you answer from a result, name its URL.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query." },
        maxResults: { type: "number", description: "Number of results, 1 to 10. Default 5." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    run: async ({ query, maxResults = 5 }, signal) => webSearch(query, Math.min(Math.max(1, maxResults), 10), signal),
  },
};

interface UrlCitation {
  type: "url_citation";
  url_citation: { url: string; title?: string; content?: string };
}

// OpenRouter runs the search (Exa) with the same API key. The harness asks for a short completion with the
// web plugin and keeps only the search results from the annotations, not the answer of that model.
async function webSearch(query: string, maxResults: number, signal: AbortSignal): Promise<string> {
  const completion = await client.chat.completions.create({
    model: "deepseek/deepseek-v4-flash",
    max_tokens: 50,
    ...{ reasoning: { enabled: false }, plugins: [{ id: "web", engine: "exa", max_results: maxResults }] },
    messages: [{ role: "user", content: query }],
  }, { signal });
  const annotations = ((completion.choices[0]?.message as { annotations?: UrlCitation[] } | undefined)?.annotations ?? [])
    .filter((annotation) => annotation.type === "url_citation");
  if (annotations.length === 0) return `no results for "${query}"`;
  return annotations
    .map(({ url_citation: { url, title, content } }, index) => {
      const snippet = (content ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
      return `${index + 1}. ${title ?? url}\n   ${url}\n   ${snippet}`;
    })
    .join("\n\n");
}

function htmlToText(html: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
  return html
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/header|\/footer)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (match, code: string) => {
      if (code[0] === "#") {
        const point = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(point) ? String.fromCodePoint(point) : match;
      }
      return entities[code.toLowerCase()] ?? match;
    })
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n\s*\n\s*/g, "\n\n")
    .trim();
}

const toolDefinitions: ChatCompletionFunctionTool[] = Object.entries(tools).map(([name, tool]) => ({
  type: "function",
  function: { name, description: tool.description, parameters: tool.parameters },
}));

// Every failure becomes text for the model, so it can correct itself instead of the harness crashing.
async function runTool(name: string, args: string, signal: AbortSignal): Promise<string> {
  const tool = tools[name];
  if (!tool) return `error: unknown tool "${name}". Available tools: ${Object.keys(tools).join(", ")}`;
  let input: unknown;
  try {
    input = JSON.parse(args || "{}");
  } catch (error) {
    return `error: arguments for ${name} are not valid JSON (${(error as Error).message}).`;
  }
  try {
    return await tool.run(input, signal);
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

function preview(text: string, maxLines = 10, maxChars = 800): string {
  const lines = text.split("\n");
  let shown = lines.slice(0, maxLines).join("\n");
  if (shown.length > maxChars) shown = shown.slice(0, maxChars);
  const hidden = text.length - shown.length;
  return hidden > 0 ? `${shown}\n… (${hidden} more characters in the session log)` : shown;
}

async function runLoop(prompt: string, signal: AbortSignal): Promise<void> {
  addMessage({ role: "user", content: prompt });
  while (true) {
    const reply = await sendMessages(conversation, signal);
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
