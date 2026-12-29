import { connect } from 'node:net';
import { portsSchema } from '@ai/contracts';
import { socketPath } from './console.ts';

if (!process.stdout.isTTY) throw new Error('로컬 터미널에서만 코드를 표시할 수 있습니다.');
const { API_PORT } = portsSchema.parse(process.env);
const socket = connect(socketPath(API_PORT));
socket.on('error', () => {
  console.error('개발 서버와 API_PORT 설정을 확인하세요.');
  process.exitCode = 1;
});
socket.on('data', (chunk) => process.stdout.write(chunk));
