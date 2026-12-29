import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { chatSubscribe, type ChatEvent } from '@ai/contracts';
import { cookieId, type Auth } from './auth.ts';
import type { Chat } from './chat.ts';

export function attachSocket(
  server: Server,
  auth: Auth,
  chat: Chat,
  webHost: string,
  apiHost: string,
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const id = cookieId(req.headers.cookie);
    if (
      req.url !== '/api/v1/ws' ||
      ![apiHost, webHost].includes(req.headers.host ?? '') ||
      req.headers.origin !== 'http://' + webHost ||
      !auth.read(id)
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      let sessionId = '';
      const expire = () => ws.close(4001, 'Login required');
      const check = () => {
        if (auth.read(id)) return true;
        expire();
        return false;
      };
      function push(event: ChatEvent) {
        if (event.sessionId !== sessionId || ws.readyState !== WebSocket.OPEN || !check()) return;
        if (ws.bufferedAmount > 2_000_000) {
          ws.close(1013);
          return;
        }
        ws.send(JSON.stringify(event));
      }
      function notifyApprovals() {
        if (ws.readyState === WebSocket.OPEN && check())
          ws.send(JSON.stringify({ type: 'approvals.changed' }));
      }
      const timer = setInterval(check, 2000);
      const onLogout = (key: string) => {
        if (key === id) expire();
      };
      auth.revoked.add(onLogout);
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        clearInterval(timer);
        chat.subscribers.delete(push);
        chat.approvalSubscribers.delete(notifyApprovals);
        auth.revoked.delete(onLogout);
      });
      ws.on('message', (data, binary) => {
        if (!check()) return;
        try {
          if (binary) throw new Error();
          const payload = JSON.parse(data.toString());
          if (payload?.type === 'approvals.subscribe') {
            chat.subscribers.delete(push);
            chat.approvalSubscribers.add(notifyApprovals);
            notifyApprovals();
            return;
          }
          const request = chatSubscribe.parse(payload);
          chat.approvalSubscribers.delete(notifyApprovals);
          sessionId = request.sessionId;
          // 구독 등록 후 동기식 DB 스냅샷으로 브라우저 상태를 교체합니다.
          chat.subscribers.add(push);
          const snapshot = chat.snapshot(sessionId);
          const after = request.lastSequence;
          if (
            after !== undefined &&
            after < snapshot.sequence &&
            snapshot.sequence - after <= 500
          ) {
            const events = chat.history(sessionId, after, snapshot.sequence);
            if (
              events.length === snapshot.sequence - after &&
              events.every((event, index) => event.sequence === after + index + 1)
            )
              push({ type: 'session.replay', sessionId, events });
          }
          // 이전 승인 이벤트를 재실행하지 않고 현재 미처리 목록으로 화면을 확정합니다.
          push(snapshot);
        } catch {
          ws.close(1008, 'Invalid subscription');
        }
      });
    });
  });
  return () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  };
}
