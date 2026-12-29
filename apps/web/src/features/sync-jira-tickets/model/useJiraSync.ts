import { useEffect, useState } from 'react';
import { useQueryClient, useMutation } from '@tanstack/react-query';
import { api } from '@/shared/api';
import { errorText } from '@/shared/lib';
export function useJiraSync(
  token: string,
  id: string | undefined,
  hasJira: boolean,
  setError: (message: string) => void,
) {
  const client = useQueryClient();
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const { mutateAsync: syncJira } = useMutation({
    mutationFn: (projectId: string) =>
      api<{ unavailable: string[]; skipped: string[] }>(
        '/projects/' + projectId + '/jira/sync',
        token,
        'POST',
      ),
  });
  useEffect(() => {
    setUnavailable([]);
    setError('');
    if (!id || !hasJira) return;
    const projectId = id;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function sync() {
      try {
        if (document.visibilityState === 'visible') {
          const result = await syncJira(projectId);
          if (active) {
            setUnavailable(result.unavailable);
            setError(
              result.skipped.length
                ? 'Jira 제목 또는 상태를 확인할 수 없는 티켓: ' + result.skipped.join(', ')
                : '',
            );
            await client.invalidateQueries({ queryKey: ['tickets', projectId] });
          }
        }
      } catch (e) {
        if (active) setError(errorText(e));
      } finally {
        if (active) timer = setTimeout(sync, 30000);
      }
    }
    void sync();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id, hasJira, client, syncJira, setError]);
  return unavailable;
}
