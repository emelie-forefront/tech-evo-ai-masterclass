import { execFile, exec, spawnSync } from "node:child_process";
import { schema, type Tool } from "./tool.ts";

// Bubblewrap makes the whole filesystem read-only except the working directory.
const sandboxed = process.platform === "linux" && spawnSync("bwrap", ["--version"]).status === 0;

if (process.platform === "linux" && !sandboxed) {
  console.error("warning: bwrap not found, bash commands run without a sandbox");
}

const bwrapArgs = (cwd: string, command: string) => [
  "--ro-bind", "/", "/",
  "--dev", "/dev",
  "--proc", "/proc",
  "--tmpfs", "/tmp",
  "--bind", cwd, cwd,
  "--chdir", cwd,
  "--unshare-all",
  "--share-net",
  "--die-with-parent",
  "sh", "-c", command,
];

export const bash: Tool = {
  description: sandboxed
    ? "Run a shell command and return its output. The command runs in a sandbox: it can write only inside the working directory."
    : "Run a shell command and return its output.",
  parameters: schema({
    command: { type: "string", description: "The command to run." },
    timeout: { type: "number", description: "Timeout in milliseconds." },
  }, ["command"]),
  run: ({ command, timeout }, signal) => new Promise((resolve) => {
    const done = (stdout: string, stderr: string) => {
      const output = `${stdout}${stderr}`.trim() || "(no output)";
      resolve(signal.aborted ? `${output}\n(the user stopped this command)` : output);
    };
    if (sandboxed) {
      execFile("bwrap", bwrapArgs(process.cwd(), command), { timeout, signal }, (_error, stdout, stderr) => done(stdout, stderr));
    } else {
      exec(command, { timeout, signal }, (_error, stdout, stderr) => done(stdout, stderr));
    }
  }),
};
