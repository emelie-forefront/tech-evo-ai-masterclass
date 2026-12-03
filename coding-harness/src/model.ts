import OpenAI from "openai";
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionFunctionTool,
  ChatCompletionMessageFunctionToolCall,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";

export type Message = ChatCompletionMessageParam;
export type AssistantMessage = ChatCompletionAssistantMessageParam & { reasoning?: string };

export const MODEL = "deepseek/deepseek-v4-flash";

// OpenRouter extension, not in the SDK types. Some providers put the whole answer in `reasoning`
// and leave `content` empty, so reasoning is turned off.
export const NO_REASONING = { reasoning: { enabled: false } };

export const client = new OpenAI({
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env["OPENROUTER_API_KEY"] ?? "",
});

// Streams the reply: text is printed as it arrives, tool call arguments are collected until the stream ends.
export async function sendMessages(
  conversation: Message[],
  tools: ChatCompletionFunctionTool[],
  signal: AbortSignal,
): Promise<AssistantMessage> {
  const stream = await client.chat.completions.create({
    model: MODEL,
    max_tokens: 4000,
    ...NO_REASONING,
    messages: conversation,
    tools,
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
