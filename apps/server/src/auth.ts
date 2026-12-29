import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Session } from '@ai/contracts';

const minute = 60_000;
const token = () => randomBytes(32).toString('base64url');
export function matches(value: string, expected: string) {
  const bytes = Buffer.from(value);
  const target = Buffer.from(expected);
  return bytes.length === target.length && timingSafeEqual(bytes, target);
}

// 서버가 재시작되면 코드와 세션은 모두 폐기됩니다.
export function cookieId(header?: string) {
  const ids = (header ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('ai_dashboard_sid='));
  return ids.length === 1 ? ids[0]!.slice('ai_dashboard_sid='.length) : '';
}
export function createAuth(now: () => number = Date.now) {
  let pending: { code: string; until: number; failures: number } | undefined;
  const sessions = new Map<string, Session & { limit: number }>();
  function purge() {
    const time = now();
    if (pending && time >= pending.until) pending = undefined;
    for (const [id, session] of sessions) if (time >= session.expiresAt) sessions.delete(id);
  }
  function issue() {
    const code = randomBytes(16).toString('base64url');
    pending = { code, until: now() + 5 * minute, failures: 0 };
    return code;
  }
  function exchange(value: string) {
    purge();
    if (!pending) return;
    if (!matches(value, pending.code)) {
      if (++pending.failures >= 5) pending = undefined;
      return;
    }
    // 비교와 소비 사이에 비동기 처리를 넣지 않습니다.
    pending = undefined;
    const id = token();
    const time = now();
    sessions.set(id, {
      csrfToken: token(),
      expiresAt: time + 30 * minute,
      limit: time + 480 * minute,
    });
    return id;
  }
  function read(id: string, activity = false): Session | undefined {
    const session = sessions.get(id);
    if (!session) return;
    const time = now();
    if (time >= session.expiresAt) {
      sessions.delete(id);
      return;
    }
    if (activity) session.expiresAt = Math.min(time + 30 * minute, session.limit);
    return { csrfToken: session.csrfToken, expiresAt: session.expiresAt };
  }
  const revoked = new Set<(id: string) => void>();
  return {
    issue,
    exchange,
    read,
    purge,
    revoked,
    revoke(id: string) {
      sessions.delete(id);
      for (const listener of revoked) listener(id);
    },
  };
}
export type Auth = ReturnType<typeof createAuth>;
