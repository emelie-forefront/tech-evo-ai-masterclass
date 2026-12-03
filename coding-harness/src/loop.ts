import { join } from "node:path";
import { createInterface } from "node:readline";
import { sendMessages } from "./model.ts";
import { loadMessages, Session, sessionPath } from "./session.ts";
import { buildSystemPrompt } from "./system-prompt.ts";
import { runTool, toolDefinitions } from "./tools/index.ts";
import { preview, ui } from "./ui.ts";

const { path, resumed } = sessionPath(process.argv.slice(2), join(process.cwd(), ".sessions"));
const history = resumed ? loadMessages(path) : [];
const session = new Session(path);
ui.info(`session log: ${path}`);
if (resumed) ui.info(`resumed ${history.length} messages`);

session.add({ role: "system", content: buildSystemPrompt(resumed ? path : null) });
// Already in the log, so they go into the conversation without being written again.
session.messages.push(...history);

// One turn: send the conversation, run the tools that the model asks for, repeat until it answers.
async function runLoop(prompt: string, signal: AbortSignal): Promise<void> {
  session.add({ role: "user", content: prompt });
  while (true) {
    const reply = await sendMessages(session.messages, toolDefinitions, signal);
    if (!signal.aborted || reply.content) session.add(reply);
    signal.throwIfAborted();

    const toolCalls = reply.tool_calls?.filter((call) => call.type === "function") ?? [];
    if (toolCalls.length === 0) break;

    for (const call of toolCalls) {
      // Every tool call needs a result, even after a stop, or the next request is rejected.
      if (signal.aborted) {
        session.add({ role: "tool", tool_call_id: call.id, content: "error: the user stopped the turn before this tool ran" });
        continue;
      }
      ui.toolCall(call.function.name, call.function.arguments);
      const output = await runTool(call.function.name, call.function.arguments, signal);
      ui.toolResult(preview(output));
      session.add({ role: "tool", tool_call_id: call.id, content: output });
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
        session.add({ role: "user", content: "[The user stopped the previous turn. Do not continue it unless the user asks.]" });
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
console.error(JSON.stringify(session.messages));
