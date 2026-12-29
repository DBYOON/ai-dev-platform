import { queryOptions } from '@tanstack/react-query';
import type { AgentSession } from '@ai/contracts';
import { api } from '@/shared/api';
export function sessionList(token: string) {
  return queryOptions({
    queryKey: ['sessions'],
    queryFn: () => api<AgentSession[]>('/sessions', token),
  });
}
