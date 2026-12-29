import { mkdirSync, lstatSync, unlinkSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Auth } from './auth.ts';

// macOS 사용자 전용 디렉터리 안에서만 콘솔 재발급 요청을 받습니다.
export function socketPath(port: number) {
  const uid = process.getuid!();
  const dir = '/tmp/ai-dashboard-' + uid;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
    throw new Error('콘솔 디렉터리 권한을 확인하세요.');
  return dir + '/' + port + '.sock';
}
export function startConsole(auth: Auth, port: number) {
  const path = socketPath(port);
  // API 포트를 먼저 확보한 프로세스만 이전 실행의 소켓을 정리합니다.
  if (existsSync(path)) {
    if (!lstatSync(path).isSocket()) throw new Error('콘솔 소켓 경로를 확인하세요.');
    unlinkSync(path);
  }
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.end(auth.issue() + '\n');
  });
  server.listen(path, () => {
    // 개발 도구의 표준 출력 로그에 코드를 남기지 않습니다.
    try {
      writeFileSync('/dev/tty', '\n일회용 로그인 코드 (5분)  ' + auth.issue() + '\n');
    } catch {
      console.log('로컬 터미널에서 pnpm auth:code 를 실행하세요.');
    }
  });
  return server;
}
