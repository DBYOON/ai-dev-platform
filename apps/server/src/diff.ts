import { constants } from 'node:fs';
import { open, realpath, lstat, readlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gitOutput, SessionError } from './worktree.ts';
import type { ChangedFile } from '@ai/contracts';

const limit = 256 * 1024;
const options = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
type Comparison = { directory: string; base: string; end?: string };
function records(output: string) {
  return output.split('\0').filter(Boolean);
}

// 미추적 파일은 Git 인덱스에 추가하지 않고 읽습니다. 링크는 대상 경로 문자열만 표시합니다.
async function newFile(root: string, name: string) {
  const path = join(root, name);
  if ((await realpath(dirname(path))) !== dirname(path))
    throw new SessionError('WORKTREE_MISMATCH');
  const st = await lstat(path);
  if (st.isSymbolicLink()) return { text: await readlink(path), binary: false, limited: false };
  if (!st.isFile() || st.size > limit) return { text: '', binary: false, limited: true };
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new SessionError('INVALID_STATE');
    const buf = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead > limit) return { text: '', binary: false, limited: true };
    const data = buf.subarray(0, bytesRead);
    return { text: data.toString('utf8'), binary: data.includes(0), limited: false };
  } finally {
    await handle.close();
  }
}
export async function changes(c: Comparison) {
  const refs = c.end ? [c.base, c.end] : [c.base];
  const [names, nums, others] = await Promise.all([
    gitOutput(c.directory, 'diff', ...options, '--name-status', '-z', ...refs, '--'),
    gitOutput(c.directory, 'diff', ...options, '--numstat', '-z', ...refs, '--'),
    c.end ? '' : gitOutput(c.directory, 'ls-files', '--others', '--exclude-standard', '-z'),
  ]);
  const counts = new Map<string, [string, string]>();
  for (const row of records(nums)) {
    const first = row.indexOf('\t'),
      second = row.indexOf('\t', first + 1);
    counts.set(row.slice(second + 1), [row.slice(0, first), row.slice(first + 1, second)]);
  }
  const files = new Map<string, ChangedFile>();
  const parts = records(names);
  for (let i = 0; i < parts.length; i += 2) {
    const code = parts[i],
      path = parts[i + 1]!;
    const [a, d] = counts.get(path) ?? ['-', '-'];
    files.set(path, {
      path,
      status: code === 'A' ? '추가' : code === 'D' ? '삭제' : '수정',
      added: a === '-' ? null : Number(a),
      removed: d === '-' ? null : Number(d),
      binary: a === '-',
      limited: false,
    });
  }
  for (const path of records(others)) {
    const item = await newFile(c.directory, path);
    const added = item.text ? item.text.split('\n').length - (item.text.endsWith('\n') ? 1 : 0) : 0;
    // 인덱스에서 삭제된 경로에 새 파일이 생기면 두 변경 모두 표시합니다.
    files.set('untracked:' + '\0' + path, {
      path,
      status: '미추적',
      added: item.binary || item.limited ? null : added,
      removed: 0,
      binary: item.binary,
      limited: item.limited,
    });
  }
  return [...files.values()];
}
export async function fileDiff(c: Comparison, path: string, untracked: boolean) {
  // 요청 경로는 Git이 보고한 변경 목록과 정확히 일치해야 합니다.
  const file = (await changes(c)).find(
    (f) => f.path === path && (f.status === '미추적') === untracked,
  );
  if (!file) throw new SessionError('NOT_FOUND', 404);
  if (file.binary || file.limited) return { patch: '', binary: file.binary, limited: file.limited };
  if (untracked) {
    const item = await newFile(c.directory, path);
    const lines = item.text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    return {
      patch: lines.map((line) => '+' + line).join('\n'),
      binary: item.binary,
      limited: item.limited,
    };
  }
  try {
    const patch = await gitOutput(
      c.directory,
      '--literal-pathspecs',
      'diff',
      ...options,
      c.base,
      ...(c.end ? [c.end] : []),
      '--',
      path,
    );
    return { patch: patch.slice(0, limit), limited: patch.length > limit, binary: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      return { patch: '', limited: true, binary: false };
    throw error;
  }
}
