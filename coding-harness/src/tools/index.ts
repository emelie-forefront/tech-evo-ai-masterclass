import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { bash } from "./bash.ts";
import { edit, read, write } from "./files.ts";
import type { Tool } from "./tool.ts";
import { fetch_content, web_search } from "./web.ts";

// The key of each entry is the tool name that the model sees.
const tools: Record<string, Tool> = { read, write, edit, bash, fetch_content, web_search };

export const toolDefinitions: ChatCompletionFunctionTool[] = Object.entries(tools).map(([name, tool]) => ({
  type: "function",
  function: { name, description: tool.description, parameters: tool.parameters },
}));

// Every failure becomes text for the model, so it can correct itself instead of the harness crashing.
export async function runTool(name: string, args: string, signal: AbortSignal): Promise<string> {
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
