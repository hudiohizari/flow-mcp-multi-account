import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";

// Copies a file the caller named into our staging folder. On a Mac, Desktop, Documents and Downloads are protected
// per app, and the process Claude Desktop starts may not read them (2026-12-06: a reference under ~/Desktop failed an
// agent batch with "EPERM ... copyfile"). copyfile also copies extended attributes, so a plain read is tried before
// giving up, and the error then says what to do instead of quoting the system call.
export function stageCopy(file: string, dest: string, copy: (from: string, to: string) => void = copyFileSync): void {
  try {
    copy(file, dest);
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw e;
    try {
      writeFileSync(dest, readFileSync(file));
    } catch {
      throw new Error(
        `The system will not let flow-mcp read ${file} (${code}). On a Mac, Desktop, Documents and Downloads are ` +
          `protected for each app: copy the file to a folder outside them (for example ${join(homedir(), "flow-mcp-out")}) and pass that path.`,
      );
    }
  }
}

// The owner process may not be allowed to read the folders macOS protects per app (Claude Desktop's own flow-mcp got
// EPERM on a reference under ~/Desktop), while a client process can. So a client copies files from there into the
// uploads folder before handing a job over, and the owner gets that path instead.
const FILE_KEYS = new Set(["first_frame", "last_frame", "reference_images", "image"]);
const WEEK_MS = 7 * 86400_000;

export interface StageOptions {
  uploadDir: string;
  protectedDirs?: string[];
  now?: () => number;
}

function handOver(path: string, opts: StageOptions, seen: Map<string, string>): string {
  if (!isAbsolute(path) || !existsSync(path)) return path;
  const inside = (dir: string) => {
    const rel = relative(dir, path);
    return !rel.startsWith("..") && !isAbsolute(rel);
  };
  const guarded = opts.protectedDirs ?? ["Desktop", "Documents", "Downloads"].map((d) => join(homedir(), d));
  if (!guarded.some(inside)) return path;
  const done = seen.get(path);
  if (done) return done;
  const now = (opts.now ?? Date.now)();
  mkdirSync(opts.uploadDir, { recursive: true });
  // Hand-over copies are only needed until the job has uploaded them: clear out any older than a week.
  for (const f of readdirSync(opts.uploadDir)) {
    const p = join(opts.uploadDir, f);
    try {
      if (f.startsWith("ho-") && now - statSync(p).mtimeMs > WEEK_MS) rmSync(p, { recursive: true, force: true });
    } catch {
      // A file removed by someone else in the meantime is fine.
    }
  }
  const dest = join(opts.uploadDir, `ho-${now.toString(36)}-${seen.size}-${basename(path)}`);
  stageCopy(path, dest);
  seen.set(path, dest);
  return dest;
}

export function stageFiles(value: unknown, opts: StageOptions, key = "", seen = new Map<string, string>()): unknown {
  if (Array.isArray(value)) return value.map((v) => stageFiles(v, opts, key, seen));
  if (typeof value === "string") return FILE_KEYS.has(key) ? handOver(value, opts, seen) : value;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stageFiles(v, opts, k, seen)]));
  }
  return value;
}
