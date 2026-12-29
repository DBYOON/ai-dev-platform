import { createChat } from './chat.ts';
import { attachSocket } from './socket.ts';
import { recoverSessions } from './sessions.ts';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './database.ts';
import { portsSchema, localHost } from '@ai/contracts';
import { createApp } from './app.ts';
import { createAuth } from './auth.ts';
import { startConsole } from './console.ts';

const { API_PORT, WEB_PORT } = portsSchema.parse(process.env);
const auth = createAuth();
const host = localHost + ':' + API_PORT;
const data = new URL('../../../data/', import.meta.url);
mkdirSync(data, { recursive: true, mode: 0o700 });
const db = openDatabase(fileURLToPath(new URL('dashboard.sqlite', data)));
const chat = createChat(db);
const webHost = localHost + ':' + WEB_PORT;
const server = createApp(auth, webHost, host, db, undefined, chat).listen(
  API_PORT,
  localHost,
  () => {
    console.log('API http://' + host);
    chat.recover();
    const stopWS = attachSocket(server, auth, chat, webHost, host);
    void recoverSessions(db).catch(() => console.error('세션 복구 실패'));
    const channel = startConsole(auth, API_PORT);
    setInterval(auth.purge, 60000).unref();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        channel.close();
        stopWS();
        void chat.shutdown().finally(() => server.close());
      });
    }
  },
);
server.once('close', () => db.close());
server.on('error', (error: NodeJS.ErrnoException) => {
  console.error('API 서버를 시작할 수 없습니다.', error.code, API_PORT);
  process.exitCode = 1;
});
