import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, dirname, relative, resolve } from 'node:path';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { z } from 'zod';

const change = z.object({
  type: z.literal('fileChange'),
  id: z.string(),
  changes: z.tuple([
    z.object({
      kind: z.discriminatedUnion('type', [
        z.object({ type: z.literal('add') }),
        z.object({ type: z.literal('update'), move_path: z.null() }),
      ]),
      path: z.string(),
      diff: z.string().min(1).max(16000),
    }),
  ]),
});

// 승인 카드 한 장에서 검토할 수 있는 단일 파일 변경을 검사합니다.
export function inspectPatch(cwd: string, item: unknown) {
  const envelope = z.object({ changes: z.array(z.unknown()) }).safeParse(item);
  if (envelope.success && envelope.data.changes.length > 1)
    return {
      reason: `한 패치에 파일 변경 ${envelope.data.changes.length}개가 포함되어 대시보드가 차단했습니다. 필요한 파일을 추려 파일 하나씩 별도 Diff로 제출하세요.`,
    };

  const parsed = change.safeParse(item);
  if (!parsed.success)
    return {
      reason:
        '승인 가능한 단일 파일 Diff 형식이 아닙니다. 추가 또는 이동 없는 수정 한 건과 16,000자 이하의 Diff를 제출하세요.',
    };
  const { path, diff, kind } = parsed.data.changes[0];
  if (kind.type === 'update') {
    const name = relative(cwd, path);
    // 승인 전후에 경로, inode, 내용이 일치하는 Git 추적 파일만 대상으로 합니다.
    if (
      resolve(cwd, name) !== path ||
      name.split('/').some((part) => part.startsWith('.') || part === 'node_modules') ||
      // 프로젝트 루트의 콘텐츠 데이터만 JSON 수정 대상으로 허용합니다.
      (name !== 'data.json' &&
        !/\.(?:[cm]?[jt]sx?|html?|css|scss|vue|svelte|py|java|go|rs|kt|swift|c|cpp|h|md|txt)$/i.test(
          name,
        ))
    )
      return {
        reason:
          '기존 파일 경로 또는 형식이 승인 범위 밖입니다. 워크트리 안의 허용된 소스 파일을 대상으로 제출하세요.',
      };
    try {
      if (realpathSync(path) !== path)
        return {
          reason: '실제 경로와 요청 경로가 다릅니다. 워크트리 파일의 실제 절대 경로로 제출하세요.',
        };
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024)
        return {
          reason:
            '파일 속성이 승인 범위를 벗어났습니다. 단일 링크의 1MiB 이하 일반 파일을 선택하세요.',
        };
      const args = ['--literal-pathspecs', '-C', cwd, 'ls-files', '--stage', '-z', '--', name];
      const tracked = execFileSync('/usr/bin/git', args, {
        encoding: 'utf8',
        timeout: 2000,
        env: { PATH: '/usr/bin:/bin', GIT_OPTIONAL_LOCKS: '0' },
      });
      if (!/^100(?:644|755) [0-9a-f]+ 0\t/.test(tracked) || tracked.split('\0').length !== 2)
        return {
          reason:
            'Git이 추적하는 일반 파일로 확인되지 않았습니다. 대상 경로와 Git 추적 상태를 확인하세요.',
        };
      const bytes = readFileSync(path);
      if (bytes.includes(0) || !diff.split('\n').some((line) => /^[-+]/.test(line)))
        return {
          reason:
            '텍스트 변경을 검증할 수 없습니다. 텍스트 파일의 추가 또는 삭제 행이 담긴 Diff를 제출하세요.',
        };
      const version = [
        stat.dev,
        stat.ino,
        stat.mode,
        createHash('sha256').update(bytes).digest('hex'),
      ].join('/');
      return { file: { path, text: diff, kind: kind.type, version } };
    } catch {
      return {
        reason:
          '파일 또는 Git 추적 정보를 읽을 수 없습니다. 워크트리 경로와 파일 접근 상태를 확인하세요.',
      };
    }
  }
  if (
    dirname(path) !== cwd ||
    !/^[-\w가-힣]+\.(md|txt)$/.test(basename(path)) ||
    path !== cwd + '/' + basename(path)
  )
    return {
      reason:
        '새 파일은 워크트리 최상위의 Markdown 또는 텍스트 문서만 승인할 수 있습니다. 대상 위치와 확장자를 확인하세요.',
    };
  if (realpathSync(cwd) !== cwd || lstatSync(path, { throwIfNoEntry: false }))
    return {
      reason:
        '새 파일 경로가 이미 존재하거나 실제 워크트리 경로와 다릅니다. 경로를 다시 확인하세요.',
    };
  return { file: { path, text: diff, kind: kind.type, version: 'absent' } };
}

export function reviewFile(cwd: string, item: unknown) {
  return inspectPatch(cwd, item).file;
}
