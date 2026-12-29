import { createContext, useContext, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, queryOptions } from '@tanstack/react-query';
import { createStore, useStore } from 'zustand';
import type { AgentSession, PendingApproval } from '@ai/contracts';
import { api } from './api';

type Navigation = {
  selected: string;
  ticketId: string;
  opened: string[];
  selectedSession: string | null;
  sheetOpen: boolean;
  setSheetOpen: (open: boolean) => void;
  focusedApproval: string | null;
  clearApprovalFocus: () => void;
  reviewApproval: (
    request: PendingApproval,
    currentProject?: string,
    previousSession?: string,
  ) => void;
  selectProject: (id: string) => void;
  selectTicket: (id: string, previous?: string) => void;
  openSession: (session: AgentSession, previous?: string) => void;
  closeTab: (tabs: AgentSession[], closed: string, active?: string) => void;
};

// 서버 데이터는 캐시에만 저장하고 서로 맞아야 하는 선택 ID들은 한 번에 변경합니다.
function createNavigation() {
  return createStore<Navigation>((set) => ({
    sheetOpen: false,
    setSheetOpen: (sheetOpen) => set({ sheetOpen }),
    focusedApproval: null,
    clearApprovalFocus: () => set({ focusedApproval: null }),
    reviewApproval: (request, currentProject, previousSession) =>
      set((state) => ({
        selected: request.projectId,
        ticketId: request.ticketId,
        selectedSession: request.sessionId,
        opened: [
          ...new Set([
            ...(currentProject === request.projectId
              ? [...state.opened, ...(previousSession ? [previousSession] : [])]
              : []),
            request.sessionId,
          ]),
        ],
        sheetOpen: false,
        focusedApproval: request.id,
      })),
    selected: '',
    ticketId: '',
    opened: [],
    selectedSession: null,
    selectProject: (selected) => set({ selected, ticketId: '', opened: [], selectedSession: null }),
    selectTicket: (ticketId, previous) =>
      set((state) => ({
        ticketId,
        selectedSession: null,
        opened: previous ? [...new Set([...state.opened, previous])] : state.opened,
      })),
    openSession: (session, previous) =>
      set((state) => ({
        opened: [...new Set([...state.opened, ...(previous ? [previous] : []), session.id])],
        ticketId: session.ticketId,
        selectedSession: session.id,
      })),
    closeTab: (tabs, closed, active) =>
      set((state) => {
        const remaining = tabs.filter((s) => s.id !== closed);
        const next = remaining.at(-1);
        return {
          opened: remaining.map((s) => s.id),
          selectedSession: closed === active ? (next?.id ?? '') : state.selectedSession,
          ticketId: closed === active && next ? next.ticketId : state.ticketId,
        };
      }),
  }));
}

const NavigationContext = createContext<ReturnType<typeof createNavigation> | null>(null);

export function WorkspaceState({ children }: { children: ReactNode }) {
  // 로그인 경계마다 새 캐시와 스토어를 만들어 다른 로그인에 상태가 남지 않게 합니다.
  const [navigation] = useState(createNavigation);
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false },
          mutations: { retry: false },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <NavigationContext.Provider value={navigation}>{children}</NavigationContext.Provider>
    </QueryClientProvider>
  );
}

export function useNavigation() {
  const store = useContext(NavigationContext);
  if (!store) throw new Error('작업실 상태가 초기화되지 않았습니다.');
  return useStore(store);
}

export function sessionList(token: string) {
  return queryOptions({
    queryKey: ['sessions'],
    queryFn: () => api<AgentSession[]>('/sessions', token),
  });
}
