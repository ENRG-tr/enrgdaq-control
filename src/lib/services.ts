/**
 * Status and start/stop control of the systemd units that run ENRGDAQ.
 *
 * Only units listed in ENRGDAQ_SERVICES can be queried or controlled.
 * Commands are executed with execFile (no shell), so unit names are never
 * interpreted by a shell.
 *
 * Env:
 *   ENRGDAQ_SERVICES        Comma-separated unit names (default: enrgdaq.service)
 *   ENRGDAQ_SERVICE_SCOPE   'user' (systemctl --user, default) or 'system'
 *   ENRGDAQ_SERVICES_MOCK   'true' to simulate units in memory (local development)
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SERVICE_ACTIONS = ['start', 'stop', 'restart'] as const;
export type ServiceAction = (typeof SERVICE_ACTIONS)[number];

export interface ServiceStatus {
  name: string;
  description: string;
  loadState: string; // loaded | not-found | ...
  activeState: string; // active | inactive | failed | activating | deactivating
  subState: string; // running | dead | exited | ...
  mainPid: number | null;
  since: string | null; // ISO timestamp of the last state change
  error?: string;
}

export function getManagedServices(): string[] {
  const raw = process.env.ENRGDAQ_SERVICES || 'enrgdaq.service';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isManagedService(name: string): boolean {
  return getManagedServices().includes(name);
}

export function isServiceAction(action: string): action is ServiceAction {
  return (SERVICE_ACTIONS as readonly string[]).includes(action);
}

function isMock(): boolean {
  return process.env.ENRGDAQ_SERVICES_MOCK === 'true';
}

function scopeArgs(): string[] {
  return process.env.ENRGDAQ_SERVICE_SCOPE === 'system' ? [] : ['--user'];
}

async function systemctl(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'systemctl',
    [...scopeArgs(), ...args],
    { timeout: 30000 },
  );
  return stdout;
}

function parseTimestamp(value: string | undefined): string | null {
  // With --timestamp=unix systemd prints "@<epoch seconds>"; empty when unset
  const m = value?.match(/^@(\d+)$/);
  if (!m) return null;
  return new Date(parseInt(m[1], 10) * 1000).toISOString();
}

async function getSystemdStatus(name: string): Promise<ServiceStatus> {
  try {
    const out = await systemctl([
      'show',
      name,
      '--no-pager',
      '--timestamp=unix',
      '-p',
      'Description,LoadState,ActiveState,SubState,MainPID,StateChangeTimestamp',
    ]);
    const props: Record<string, string> = {};
    for (const line of out.split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) props[line.slice(0, idx)] = line.slice(idx + 1);
    }
    const pid = parseInt(props.MainPID || '0', 10);
    return {
      name,
      description: props.Description || name,
      loadState: props.LoadState || 'unknown',
      activeState: props.ActiveState || 'unknown',
      subState: props.SubState || 'unknown',
      mainPid: pid > 0 ? pid : null,
      since: parseTimestamp(props.StateChangeTimestamp),
    };
  } catch (e) {
    return {
      name,
      description: name,
      loadState: 'unknown',
      activeState: 'unknown',
      subState: 'unknown',
      mainPid: null,
      since: null,
      error: e instanceof Error ? e.message : 'systemctl failed',
    };
  }
}

// --- Mock backend (local development without systemd) ---

const mockState = new Map<string, { active: boolean; since: string; pid: number }>();

function getMockStatus(name: string): ServiceStatus {
  if (!mockState.has(name)) {
    mockState.set(name, {
      active: true,
      since: new Date().toISOString(),
      pid: 1000 + mockState.size,
    });
  }
  const s = mockState.get(name)!;
  return {
    name,
    description: `${name} (mock)`,
    loadState: 'loaded',
    activeState: s.active ? 'active' : 'inactive',
    subState: s.active ? 'running' : 'dead',
    mainPid: s.active ? s.pid : null,
    since: s.since,
  };
}

function runMockAction(name: string, action: ServiceAction) {
  const prev = mockState.get(name);
  const active = action !== 'stop';
  mockState.set(name, {
    active,
    since: new Date().toISOString(),
    pid: active ? Math.floor(Math.random() * 90000) + 10000 : (prev?.pid ?? 0),
  });
}

// --- Public API ---

export async function getServiceStatuses(): Promise<ServiceStatus[]> {
  const names = getManagedServices();
  if (isMock()) return names.map(getMockStatus);
  return Promise.all(names.map(getSystemdStatus));
}

export async function runServiceAction(
  name: string,
  action: ServiceAction,
): Promise<ServiceStatus> {
  if (!isManagedService(name)) {
    throw new Error(`Service "${name}" is not managed by this panel`);
  }
  if (isMock()) {
    runMockAction(name, action);
    return getMockStatus(name);
  }
  await systemctl([action, name]);
  return getSystemdStatus(name);
}
