import { healthPath, healthSchema, type Health } from '@ai/contracts';

export async function checkHealth(signal: AbortSignal): Promise<Health> {
  const response = await fetch(healthPath, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('API 응답 오류 (HTTP ' + response.status + ')');
  return healthSchema.parse(await response.json());
}
