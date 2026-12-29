import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, realpath, lstat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { AgentSession } from '@ai/contracts';

export class SessionError extends Error {
  status: number;
  constructor(code: string, status = 409) {
    super(code);
    this.status = status;
  }
}
export type Tree = NonNullable<AgentSession['worktree']>;

// Git 인자는 셸을 거치지 않습니다. 체크아웃 훅, 외부 감시기, 네트워크 사용을 제한합니다.
export async function gitOutput(repo: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)(
    '/usr/bin/git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'submodule.recurse=false',
      '-C',
      repo,
      ...args,
    ],
    {
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: '/usr/bin:/bin',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_OPTIONAL_LOCKS: '0',
      },
    },
  );
  return stdout;
}
async function git(repo: string, ...args: string[]) {
  return (await gitOutput(repo, ...args)).trimEnd();
}
export async function validate(repo: string) {
  try {
    if (
      (await realpath(repo)) !== repo ||
      (await git(repo, 'rev-parse', '--show-toplevel')) !== repo
    )
      throw new Error();
    const keys = await git(repo, 'config', '--name-only', '--list');
    if (/^filter\..+\.(clean|smudge|process)$/im.test(keys)) throw new SessionError('GIT_FILTER');
  } catch (error) {
    if (error instanceof SessionError) throw error;
    throw new SessionError('INVALID_REPOSITORY', 422);
  }
}
export async function branches(repo: string) {
  await validate(repo);
  const names = (await git(repo, 'for-each-ref', '--format=%(refname:strip=2)', 'refs/heads/'))
    .split('\n')
    .filter(Boolean);
  const current = await git(repo, 'branch', '--show-current');
  return { names, current: names.includes(current) ? current : (names[0] ?? '') };
}
export async function baseCommit(repo: string, branch: string) {
  await validate(repo);
  try {
    if (branch.startsWith('-')) throw new Error();
    await git(repo, 'check-ref-format', 'refs/heads/' + branch);
    return await git(repo, 'rev-parse', '--verify', 'refs/heads/' + branch + '^{commit}');
  } catch {
    throw new SessionError('INVALID_BRANCH', 422);
  }
}
export function managedPath(root: string, project: string, id: string) {
  if (![project, id].every((part) => /^[a-zA-Z0-9_-]+$/.test(part)))
    throw new SessionError('UNSAFE_PATH');
  return join(resolve(root), project, id);
}
async function checkRoot(repo: string, root: string, project: string) {
  const dir = join(root, project);
  if (root === repo || root.startsWith(repo + sep) || repo.startsWith(root + sep))
    throw new SessionError('UNSAFE_PATH');
  for (const folder of [root, dir]) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if ((await realpath(folder)) !== folder) throw new SessionError('UNSAFE_PATH');
  }
}
export async function createTree(
  repo: string,
  root: string,
  project: string,
  id: string,
  branch: string,
  plan: (path: string, branch: string, commit: string) => void,
) {
  const commit = await baseCommit(repo, branch);
  const path = managedPath(root, project, id);
  await checkRoot(repo, root, project);
  const name = 'codex/' + id;
  const existing = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (existing) throw new SessionError('UNSAFE_PATH');
  plan(path, name, commit);
  await git(repo, 'worktree', 'add', '-b', name, path, commit);
  return { path, branch: name, baseCommit: commit };
}
export async function verifyTree(
  repo: string,
  root: string,
  project: string,
  id: string,
  tree: Tree,
) {
  try {
    const path = managedPath(root, project, id);
    if (tree.path !== path || tree.branch !== 'codex/' + id || (await realpath(path)) !== path)
      throw new Error();
    await validate(repo);
    await validate(path);
    const common = async (dir: string) =>
      realpath(resolve(dir, await git(dir, 'rev-parse', '--git-common-dir')));
    if ((await common(path)) !== (await common(repo))) throw new Error();
    if ((await git(path, 'symbolic-ref', 'HEAD')) !== 'refs/heads/' + tree.branch)
      throw new Error();
    const registered = (await git(repo, 'worktree', 'list', '--porcelain', '-z')).split('\0\0');
    if (
      !registered.some(
        (entry) =>
          entry.startsWith('worktree ' + path + '\0') &&
          entry.split('\0').includes('branch refs/heads/' + tree.branch),
      )
    )
      throw new Error();
  } catch {
    throw new SessionError('WORKTREE_MISMATCH');
  }
}
export async function removeTree(
  repo: string,
  root: string,
  project: string,
  id: string,
  tree: Tree,
) {
  await verifyTree(repo, root, project, id, tree);
  // 무시된 파일도 확인합니다. 강제 제거 및 브랜치 삭제는 제공하지 않습니다.
  const changes = await git(
    tree.path,
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--ignored',
    '--ignore-submodules=none',
  );
  if (changes) throw new SessionError('WORKTREE_DIRTY');
  await git(repo, 'worktree', 'remove', tree.path);
}
