import { defineConfig, loadEnv } from 'vite';
import { connect } from 'node:net';
import { authPaths } from '@ai/contracts';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { localHost, portsSchema } from '@ai/contracts';

export default defineConfig(({ mode, command, isPreview }) => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  // 브라우저에는 API 키나 서버 환경변수를 전달하지 않습니다.
  const { WEB_PORT, API_PORT } = portsSchema.parse(loadEnv(mode, root, ['WEB_PORT', 'API_PORT']));
  const autoLogin =
    command === 'serve' &&
    !isPreview &&
    mode === 'development' &&
    loadEnv(mode, root, 'LOCAL_TEST_AUTO_LOGIN').LOCAL_TEST_AUTO_LOGIN === '1';
  return {
    resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
    define: { 'import.meta.env.LOCAL_TEST_AUTO_LOGIN': JSON.stringify(autoLogin) },
    plugins: [
      react(),
      {
        name: 'local-test-login',
        configureServer(server) {
          if (!autoLogin) return;
          // 로컬 개발 화면에서만 콘솔 코드를 기존 세션 쿠키로 교환합니다.
          server.middlewares.use('/__local-test/login', async (req, res) => {
            const host = localHost + ':' + WEB_PORT;
            res.setHeader('Cache-Control', 'no-store');
            if (
              req.method !== 'POST' ||
              req.headers.host !== host ||
              req.headers.origin !== 'http://' + host ||
              req.headers['x-local-test'] !== '1' ||
              req.socket.remoteAddress !== localHost
            ) {
              res.writeHead(403).end();
              return;
            }
            try {
              const socket = connect(
                '/tmp/ai-dashboard-' + process.getuid!() + '/' + API_PORT + '.sock',
              );
              socket.setTimeout(3000, () => socket.destroy(new Error('콘솔 응답 시간 초과')));
              let code = '';
              for await (const chunk of socket) code += chunk;
              const reply = await fetch(
                'http://' + localHost + ':' + API_PORT + authPaths.exchange,
                {
                  method: 'POST',
                  headers: { origin: 'http://' + host, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ code: code.trim() }),
                  signal: AbortSignal.timeout(3000),
                },
              );
              const cookie = reply.headers.get('set-cookie');
              if (!reply.ok || !cookie) throw new Error('세션 교환 실패');
              res.setHeader('Set-Cookie', cookie);
              res.setHeader('Content-Type', 'application/json');
              res.end(await reply.text());
            } catch {
              res.writeHead(503).end();
            }
          });
        },
      },
    ],
    server: {
      host: localHost,
      port: WEB_PORT,
      strictPort: true,
      fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/data/**', '**/*.sqlite*'] },
      cors: false,
      proxy: { '/api': { ws: true, target: 'http://' + localHost + ':' + API_PORT } },
    },
  };
});
