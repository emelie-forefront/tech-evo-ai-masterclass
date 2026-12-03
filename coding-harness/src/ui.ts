import { styleText } from "node:util";

// styleText only adds colors when stdout is a terminal, so piped output and logs stay plain.
export const ui = {
  prompt: styleText(["bold", "green"], "> "),
  info: (text: string) => console.log(styleText("dim", text)),
  error: (text: string) => console.log(styleText("red", text)),
  toolCall: (name: string, args: string) => console.log(styleText("yellow", `● ${name}`) + styleText("dim", ` ${args}`)),
  toolResult: (text: string) => console.log(text.split("\n").map((line) => styleText("gray", `  │ ${line}`)).join("\n")),
};

// Short version of a tool result for the terminal. The session log keeps the full text.
export function preview(text: string, maxLines = 10, maxChars = 800): string {
  const lines = text.split("\n");
  let shown = lines.slice(0, maxLines).join("\n");
  if (shown.length > maxChars) shown = shown.slice(0, maxChars);
  const hidden = text.length - shown.length;
  return hidden > 0 ? `${shown}\n… (${hidden} more characters in the session log)` : shown;
}
