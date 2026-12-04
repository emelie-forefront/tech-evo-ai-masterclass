import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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
