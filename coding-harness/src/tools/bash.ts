import { exec } from "node:child_process";
import { schema, type Tool } from "./tool.ts";

// Runs in cmd.exe on Windows and /bin/sh elsewhere. Not covered by the write guardrail.
export const bash: Tool = {
  description: "Run a shell command and return its output.",
  parameters: schema({
    command: { type: "string", description: "The command to run." },
    timeout: { type: "number", description: "Timeout in milliseconds." },
  }, ["command"]),
  run: ({ command, timeout }, signal) => new Promise((resolve) => {
    exec(command, { timeout, signal }, (_error, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim() || "(no output)";
      resolve(signal.aborted ? `${output}\n(the user stopped this command)` : output);
    });
  }),
};
