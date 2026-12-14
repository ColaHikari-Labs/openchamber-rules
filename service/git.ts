// `git` is the only program this service runs. It answers one question: which
// repository does a directory belong to? The host hands us the permission for
// `git` alone, and a failure is ordinary: the directory is simply not matched.
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 5_000;

export const realpathOrSelf = async (value: string): Promise<string> => {
  try {
    return await realpath(value);
  } catch {
    return path.resolve(value);
  }
};

export const sameDirectory = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b);

/**
 * The common git directory (the main checkout's `.git`) for `directory`, so a
 * worktree outside the project root can be recognized as part of the project.
 * `null` when git is absent, the directory is not a repository, or git refuses.
 */
export const gitCommonDir = async (directory: string): Promise<string | null> => {
  const cwd = path.resolve(directory);
  const attempts = [
    ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    // git older than 2.31 does not know --path-format.
    ['-C', cwd, 'rev-parse', '--git-common-dir'],
  ];
  for (const args of attempts) {
    try {
      const { stdout } = await run('git', args, { timeout: GIT_TIMEOUT_MS, windowsHide: true });
      const line = String(stdout).trim();
      if (!line) continue;
      const absolute = path.isAbsolute(line) ? line : path.resolve(cwd, line);
      return await realpathOrSelf(absolute);
    } catch {
      // Try the older spelling, then give up: a missing git is not an error.
    }
  }
  return null;
};
