import { create } from 'zustand';
import { API, type RunType, type AuthUserInfo } from './api-client';
import type { Run, ClientStatus, LogEntry, Client } from './types';
import type { UserRole } from './auth';

interface AppState {
  // Client State
  clients: Client[];
  selectedClient: string | null;
  clientStatus: ClientStatus | null;
  clientOnline: boolean;
  logs: LogEntry[];
  logsLimit: number;
  role: UserRole;
  isAdmin: boolean;
  canControlRuns: boolean;
  canSendMessages: boolean;
  userInfo: AuthUserInfo | null;

  // Run State
  runs: Run[];
  runsTotal: number;
  runsPage: number;
  runsLimit: number;
  activeRun: Run | null;
  runTypes: RunType[];

  // Polling State
  lastUpdatedAt: number;
  isPolling: boolean;
  pollingError: string | null;

  // Actions
  fetchClients: () => Promise<boolean>;
  selectClient: (id: string) => void;
  pollClientStatus: () => Promise<boolean>;
  checkAuthStatus: () => Promise<void>;
  increaseLogsLimit: () => void;
  setPollingState: (state: {
    isPolling?: boolean;
    lastUpdatedAt?: number;
    pollingError?: string | null;
  }) => void;

  startRun: (
    description: string,
    runTypeId?: number,
    parameterValues?: Record<string, string>,
    scheduledEndTime?: Date | null,
    channelEnableMask?: number,
  ) => Promise<void>;
  stopRun: () => Promise<void>;
  deleteRun: (runId: number) => Promise<void>;
  fetchRuns: () => Promise<boolean>;
  setRunsPage: (page: number) => void;
  fetchRunTypes: () => Promise<void>;
}

export const useStore = create<AppState>((set, get) => ({
  clients: [],
  selectedClient: null,
  clientStatus: null,
  clientOnline: false,
  logs: [],
  logsLimit: 150,
  role: 'visitor' as UserRole,
  isAdmin: false,
  canControlRuns: false,
  canSendMessages: false,
  userInfo: null,

  runs: [],
  runsTotal: 0,
  runsPage: 1,
  runsLimit: 10,
  activeRun: null,
  runTypes: [],

  lastUpdatedAt: 0,
  isPolling: false,
  pollingError: null,

  setPollingState: (state) => {
    set(state);
  },

  fetchClients: async () => {
    try {
      const clients = await API.getClients();
      set({ clients });
      if (!get().selectedClient && clients.length > 0) {
        set({ selectedClient: clients[0].id });
      }
      return true;
    } catch (e) {
      console.error('Failed to fetch clients', e);
      return false;
    }
  },

  selectClient: (id: string) => {
    set({ selectedClient: id, logs: [], logsLimit: 150 });
    get().pollClientStatus();
  },

  increaseLogsLimit: () => {
    set((state) => ({ logsLimit: state.logsLimit + 150 }));
    get().pollClientStatus();
  },

  pollClientStatus: async () => {
    const { selectedClient, logsLimit } = get();
    if (!selectedClient) return true;

    try {
      // Simple ping check via status
      const status = await API.getStatus(selectedClient);
      const newLogs = await API.getLogs(selectedClient, logsLimit);
      set({ clientOnline: true, clientStatus: status, logs: newLogs });

      // Also refresh runs periodically to check status updates?
      // Actually fetchRuns is called manually or by actions.
      // Polling dashboard usually refreshes runs too or we rely on websockets/events?
      // The existing code did NOT poll fetchRuns inside pollClientStatus, so I leave it.
      return true;
    } catch {
      set({ clientOnline: false, clientStatus: null });
      return false;
    }
  },

  checkAuthStatus: async () => {
    try {
      const { role, userInfo } = await API.getAuthStatus();
      set({
        role,
        isAdmin: role === 'admin',
        canControlRuns: role === 'admin' || role === 'user',
        canSendMessages: role === 'admin' || role === 'user',
        userInfo,
      });
    } catch (e) {
      console.error('Failed to fetch auth status', e);
      set({
        role: 'visitor' as UserRole,
        isAdmin: false,
        canControlRuns: false,
        canSendMessages: false,
        userInfo: null,
      });
    }
  },

  fetchRuns: async () => {
    const { runsPage, runsLimit } = get();
    try {
      const { runs, total, activeRun } = await API.getRuns(runsPage, runsLimit);
      set({ runs, runsTotal: total, activeRun });
      return true;
    } catch (e) {
      console.error('Failed to fetch runs', e);
      return false;
    }
  },

  setRunsPage: (page: number) => {
    set({ runsPage: page });
    get().fetchRuns();
  },

  fetchRunTypes: async () => {
    try {
      const runTypes = await API.getRunTypes();
      set({ runTypes });
    } catch (e) {
      console.error('Failed to fetch run types', e);
    }
  },

  startRun: async (
    description: string,
    runTypeId?: number,
    parameterValues?: Record<string, string>,
    scheduledEndTime?: Date | null,
    channelEnableMask?: number,
  ) => {
    const { selectedClient } = get();
    if (!selectedClient) throw new Error('No client selected');
    try {
      await API.startRun(
        description,
        selectedClient,
        runTypeId,
        parameterValues,
        scheduledEndTime,
        channelEnableMask,
      );
      set({ runsPage: 1 }); // Reset to first page on new run
      await get().fetchRuns();
    } catch (e) {
      // Refresh runs so a FAILED run (if created) becomes visible immediately
      // instead of staying stuck on stale PENDING until next poll.
      set({ runsPage: 1 });
      await get().fetchRuns();
      throw e;
    }
  },

  stopRun: async () => {
    const { activeRun, selectedClient } = get();
    if (!activeRun || !selectedClient) return;
    await API.stopRun(activeRun.id, selectedClient);
    await get().fetchRuns();
  },

  deleteRun: async (runId: number) => {
    await API.deleteRun(runId);
    await get().fetchRuns();
  },
}));
