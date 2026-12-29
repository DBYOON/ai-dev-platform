import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ProjectTest, ProjectTestOutcome } from '@ai/contracts';

type Result = {
  status: string;
  error?: { message?: string };
  attachments: { name: string; contentType: string; path?: string }[];
};
type Suite = {
  title: string;
  suites?: Suite[];
  specs: {
    title: string;
    file: string;
    tests: { projectName: string; status: string; results: Result[] }[];
  }[];
};
type JsonReport = { config: { rootDir: string }; suites: Suite[]; errors: { message?: string }[] };
type Entry = ProjectTest & { selector: string; result?: Result; outcome: string };
type Image = { id: string; bytes: Buffer };

function entries(report: JsonReport, cwd: string) {
  const found: Entry[] = [];
  function visit(suite: Suite, parents: string[]) {
    for (const spec of suite.specs) {
      const titles = [...parents, spec.title];
      for (const test of spec.tests) {
        const project = test.projectName;
        const tokens = ['[' + project + ']', spec.file, ...titles];
        // Playwright의 test-list 포맷에서 다른 테스트로 해석될 수 있는 이름은 실행하지 않습니다.
        if (tokens.some((t) => /[\r\n›]/u.test(t) || t !== t.trim() || !t))
          throw Error('테스트 이름에 test-list에서 구분할 수 없는 문자 또는 공백이 있습니다.');
        const selector = tokens.join(' › ');
        const result = test.results.at(-1);
        found.push({
          id: createHash('sha256').update(selector).digest('hex'),
          selector,
          file: relative(cwd, resolve(report.config.rootDir, spec.file)),
          title: titles.join(' › '),
          project,
          outcome: test.status,
          ...(result ? { result } : {}),
        });
      }
    }
    for (const child of suite.suites ?? []) visit(child, [...parents, child.title]);
  }
  for (const file of report.suites) visit(file, []);
  return found;
}

function localCli(cwd: string) {
  for (const pkg of ['@playwright/test', 'playwright']) {
    const cli = join(cwd, 'node_modules', pkg, 'cli.js');
    if (existsSync(cli)) return cli;
  }
  throw Error(
    '현재 작업 폴더에서 Playwright 실행기를 찾지 못해 테스트 목록을 불러올 수 없습니다. 이 화면은 JavaScript·TypeScript용 Playwright 테스트만 지원합니다.',
  );
}

function invoke(cli: string, cwd: string, args: string[], reportPath: string, timeout: number) {
  return new Promise<{ code: number | null; log: string }>((done, fail) => {
    // 대상 프로젝트에 대시보드의 Jira 토큰·로그인 환경 변수를 상속하지 않습니다.
    const env: NodeJS.ProcessEnv = { PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath, FORCE_COLOR: '0' };
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'PLAYWRIGHT_BROWSERS_PATH'])
      if (process.env[key]) env[key] = process.env[key];
    const child = spawn(process.execPath, [cli, 'test', '--reporter=json', ...args], {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '',
      timedOut = false;
    const record = (chunk: Buffer) => {
      log = (log + chunk.toString()).slice(-6000);
    };
    child.stderr.on('data', record);
    child.stdout.on('data', record);
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid)
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* 이미 종료됨 */
        }
    }, timeout);
    child.on('error', (error) => {
      clearTimeout(timer);
      fail(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut)
        fail(Error('실행 제한 시간을 초과했습니다. 테스트 또는 webServer 준비 상태를 확인하세요.'));
      else done({ code, log: stripVTControlCharacters(log).trim() });
    });
  });
}
async function readReport(path: string, log: string): Promise<JsonReport> {
  if (!existsSync(path)) throw Error(log || 'Playwright 리포트가 생성되지 않았습니다.');
  if ((await stat(path)).size > 32 * 1024 * 1024)
    throw Error('Playwright 리포트가 32 MiB를 초과했습니다.');
  return JSON.parse(await readFile(path, 'utf8'));
}
function errors(report: JsonReport) {
  return report.errors
    .map((e) => stripVTControlCharacters(e.message ?? ''))
    .join('\n')
    .slice(0, 6000);
}

export async function discoverProjectTests(cwd: string) {
  const cli = localCli(cwd),
    dir = await mkdtemp(join(tmpdir(), 'dashboard-pw-list-'));
  try {
    const file = join(dir, 'report.json');
    const { code, log } = await invoke(cli, cwd, ['--list', '--pass-with-no-tests'], file, 30000);
    const report = await readReport(file, log);
    if (code !== 0 || report.errors.length)
      throw Error(errors(report) || log || '테스트 수집 실패');
    return entries(report, cwd);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function runProjectTests(cwd: string, selected: Entry[]) {
  const cli = localCli(cwd),
    dir = await mkdtemp(join(tmpdir(), 'dashboard-pw-run-'));
  // 원본 설정 옆에서 가져와 testDir, webServer.cwd, 스냅샷 상대 경로를 유지합니다.
  const wrapper = join(cwd, '.dashboard-' + randomUUID() + '.config.mts');
  const artifacts = join(dir, 'artifacts'),
    file = join(dir, 'report.json');
  try {
    const config = ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs']
      .map((ext) => 'playwright.config.' + ext)
      .find((name) => existsSync(join(cwd, name)));
    const source = config
      ? 'import original from ' + JSON.stringify('./' + config) + ';'
      : 'const original = {};';
    await writeFile(
      wrapper,
      source +
        `
const config = original.default ?? original;
const servers = config.webServer ? [config.webServer].flat() : [];
export default {...config,
  use: {screenshot:'only-on-failure', ...config.use},
  ...(servers.length ? {webServer:servers.map(s=>({...s,reuseExistingServer:false}))} : {})
};`,
      { flag: 'wx' },
    );
    const list = join(dir, 'selected.txt');
    await writeFile(list, selected.map((t) => t.selector).join('\n'));
    const { code, log } = await invoke(
      cli,
      cwd,
      [
        '--config',
        wrapper,
        '--test-list',
        list,
        '--output',
        artifacts,
        '--update-snapshots=none',
        '--global-timeout=210000',
      ],
      file,
      225000,
    );
    const report = await readReport(file, log);
    const outcomes: ProjectTestOutcome[] = [],
      images: Image[] = [];
    let bytes = 0;
    const reported = entries(report, cwd);
    const outputRoot = await realpath(artifacts).catch(() => '');
    for (const item of reported) {
      const result = item.result;
      const detail = stripVTControlCharacters(result?.error?.message ?? '').slice(0, 8000);
      const browserUnavailable =
        /browserType\.launch:.*(?:Executable doesn't exist|distribution .* is not found|Host system is missing dependencies)/is.test(
          detail,
        );
      const status: ProjectTestOutcome['status'] =
        !result || result.status === 'interrupted' || browserUnavailable
          ? '실행 불가'
          : item.outcome === 'skipped'
            ? '건너뜀'
            : item.outcome === 'flaky'
              ? '재시도 통과'
              : item.outcome === 'expected'
                ? '통과'
                : '실패';
      const row: ProjectTestOutcome = {
        title: item.title,
        file: item.file,
        project: item.project,
        status,
        detail,
        images: [],
      };
      outcomes.push(row);
      for (const a of result?.attachments ?? []) {
        if (a.contentType !== 'image/png' || !a.path) continue;
        const path = await realpath(a.path).catch(() => '');
        // Playwright는 비교 기준 PNG를 저장소의 스냅샷 디렉터리에서 직접 참조할 수도 있습니다.
        if (!(outputRoot && path.startsWith(outputRoot + sep)) && !path.startsWith(cwd + sep))
          continue;
        const size = (await stat(path)).size;
        if (size > 8 * 1024 * 1024 || bytes + size > 32 * 1024 * 1024) continue;
        const data = await readFile(path);
        if (!data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) continue;
        const id = randomUUID();
        bytes += data.length;
        images.push({ id, bytes: data });
        row.images.push({ id, name: a.name || basename(path) });
      }
    }
    const executed = new Set(reported.map((test) => test.id));
    const missing = selected.some((t) => !executed.has(t.id));
    const blocked =
      missing ||
      report.errors.length > 0 ||
      outcomes.some((r) => r.status === '실행 불가') ||
      (code !== 0 && !outcomes.some((r) => r.status === '실패'));
    return {
      outcomes,
      images,
      blocked,
      detail:
        errors(report) ||
        (missing
          ? '선택한 테스트 구성이 변경되었습니다. 목록을 다시 확인하세요.'
          : blocked
            ? log
            : ''),
    };
  } finally {
    await rm(wrapper, { force: true });
    await rm(dir, { recursive: true, force: true });
  }
}
