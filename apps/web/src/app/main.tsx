import { initializeTheme } from '@/shared/theme';
import { ServerState } from './providers/ServerState';
import { ServerHealth } from '@/pages/server-health';
import { Workspace } from '@/pages/workspace';
import { createRoot } from 'react-dom/client';
import './styles/style.css';
import { Auth } from '@/features/authenticate';

initializeTheme();
createRoot(document.getElementById('root')!).render(
  <Auth>
    {(token) => (
      <ServerState key={token}>
        <Workspace token={token} health={<ServerHealth />} />
      </ServerState>
    )}
  </Auth>,
);
