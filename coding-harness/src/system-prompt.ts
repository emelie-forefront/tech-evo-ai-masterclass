import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { arch, release, type } from "node:os";
import { join, relative } from "node:path";

// Everything the model knows about this machine and project comes from here.
// `resumedFrom` is the session log of a resumed session.
export function buildSystemPrompt(resumedFrom: string | null): string {
  return `You are a coding assistant operating inside a coding agent harness. Help users inspect files, run commands, and modify code. Use the tools you are given when you need to look at or change something.

<cwd>
${process.cwd().replace(/\\/g, "/")}
</cwd>

<environment>
${environmentFacts()}
</environment>
${projectInstructions()}${skillsSection()}${resumeNote(resumedFrom)}`;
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

function findSkillFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return findSkillFiles(path);
    return entry.name === "SKILL.md" ? [path] : [];
  });
}

function resumeNote(resumedFrom: string | null): string {
  if (!resumedFrom) return "";
  return `
<resumed_session>
This session continues an earlier conversation from ${resumedFrom.replace(/\\/g, "/")}. Files may have changed since the earlier tool results. Read a file again before you edit it or rely on its content.
</resumed_session>
`;
}
