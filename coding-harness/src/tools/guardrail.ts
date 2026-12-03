import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// Hard rule in the harness, not in the prompt: the model cannot talk its way past it.
// Resolves `..` and symlinks before it compares paths. lstat also finds dangling symlinks, which
// realpath then rejects, so a link cannot point a write outside the working directory.
// Returns a refusal for the model, or null when the path is allowed.
export function outsideWorkdir(path: string): string | null {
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
