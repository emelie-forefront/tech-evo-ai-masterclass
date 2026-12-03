import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { outsideWorkdir } from "./guardrail.ts";
import { schema, type Tool } from "./tool.ts";

export const read: Tool = {
  description: "Read a file's contents.",
  parameters: schema({ path: { type: "string", description: "Path of the file, relative to the working directory or absolute." } }, ["path"]),
  run: ({ path }) => readFile(path, "utf8"),
};

export const write: Tool = {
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
};

export const edit: Tool = {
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
};
