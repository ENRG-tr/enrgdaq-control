/**
 * Status and start/stop/restart control of the systemd units around ENRGDAQ.
 *
 * Backends (first match wins):
 *   - mock:   ENRGDAQ_SERVICES_MOCK=true simulates units in memory (local dev).
 *   - helper: ENRGDAQ_SERVICE_HELPER=/usr/local/sbin/enrgdaq-svc runs a
 *             root-owned helper through `sudo -n`. The helper holds the
 *             allowlist, so it can manage other users' units (e.g. the
 *             webservice account) and system units (e.g. nginx).
 *             See deploy/enrgdaq-svc.
 *   - direct: runs `systemctl --user` (or plain systemctl when
 *             ENRGDAQ_SERVICE_SCOPE=system) for the units in ENRGDAQ_SERVICES
 *             (default: enrgdaq.service). Only reaches the panel user's units.
 *
 * Commands are executed with execFile (no shell), and only allowlisted units
 * can be queried or controlled.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 90000;

export const SERVICE_ACTIONS = ['start', 'stop', 'restart'] as const;
export type ServiceAction = (typeof SERVICE_ACTIONS)[number];

export interface ServiceStatus {
  name: string; // key used by the API
  unit: string; // systemd unit name
  owner: string; // account running it ('system' for system units)
  description: string;
  loadState: string; // loaded | not-found | ...
  activeState: string; // active | inactive | failed | activating | deactivating
  subState: string; // running | dead | exited | ...
  mainPid: number | null;
  since: string | null; // ISO timestamp of the last state change
  error?: string;
}

interface ManagedService {
  name: string;
  unit: string;
  owner: string;
}

export function isServiceAction(action: string): action is ServiceAction {
  return (SERVICE_ACTIONS as readonly string[]).includes(action);
}

function isMock(): boolean {
  return process.env.ENRGDAQ_SERVICES_MOCK === 'true';
}

function helperPath(): string | null {
  return process.env.ENRGDAQ_SERVICE_HELPER || null;
}

function errorText(e: unknown): string {
  const err = e as { stderr?: string; message?: string };
  return (err.stderr || '').trim() || err.message || 'command failed';
}

// --- Unit lists ---

function getConfiguredUnits(): ManagedService[] {
  const owner =
    process.env.ENRGDAQ_SERVICE_SCOPE === 'system'
      ? 'system'
      : process.env.USER || 'user';
  return (process.env.ENRGDAQ_SERVICES || 'enrgdaq.service')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((unit) => ({ name: unit, unit, owner }));
}

async function getHelperUnits(helper: string): Promise<ManagedService[]> {
  const { stdout } = await execFileAsync('sudo', ['-n', helper, 'list'], {
    timeout: COMMAND_TIMEOUT_MS,
  });
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, scope, owner, unit] = line.split('\t');
      return { name, unit, owner: scope === 'system' ? 'system' : owner };
    });
}

export async function getManagedServices(): Promise<ManagedService[]> {
  const helper = helperPath();
  if (helper && !isMock()) return getHelperUnits(helper);
  return getConfiguredUnits();
}

// --- systemctl output parsing ---

function parseTimestamp(value: string | undefined): string | null {
  // With --timestamp=unix systemd prints "@<epoch seconds>"; empty when unset
  const m = value?.match(/^@(\d+)$/);
  if (!m) return null;
  return new Date(parseInt(m[1], 10) * 1000).toISOString();
}

function parseShow(svc: ManagedService, out: string): ServiceStatus {
  const props: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) props[line.slice(0, idx)] = line.slice(idx + 1);
  }
  const pid = parseInt(props.MainPID || '0', 10);
  return {
    ...svc,
    description: props.Description || svc.unit,
    loadState: props.LoadState || 'unknown',
    activeState: props.ActiveState || 'unknown',
    subState: props.SubState || 'unknown',
    mainPid: pid > 0 ? pid : null,
    since: parseTimestamp(props.StateChangeTimestamp),
  };
}

function unknownStatus(svc: ManagedService, error: string): ServiceStatus {
  return {
    ...svc,
    description: svc.unit,
    loadState: 'unknown',
    activeState: 'unknown',
    subState: 'unknown',
    mainPid: null,
    since: null,
    error,
  };
}

// --- Real backends ---

function directScopeArgs(): string[] {
  return process.env.ENRGDAQ_SERVICE_SCOPE === 'system' ? [] : ['--user'];
}

async function runCommand(svc: ManagedService, verb: string): Promise<string> {
  const helper = helperPath();
  if (helper) {
    const { stdout } = await execFileAsync(
      'sudo',
      ['-n', helper, verb, svc.name],
      { timeout: COMMAND_TIMEOUT_MS },
    );
    return stdout;
  }
  const args =
    verb === 'status'
      ? [
          'show',
          svc.unit,
          '--no-pager',
          '--timestamp=unix',
          '-p',
          'Description,LoadState,ActiveState,SubState,MainPID,StateChangeTimestamp',
        ]
      : [verb, svc.unit];
  const { stdout } = await execFileAsync(
    'systemctl',
    [...directScopeArgs(), ...args],
    { timeout: COMMAND_TIMEOUT_MS },
  );
  return stdout;
}

async function getStatus(svc: ManagedService): Promise<ServiceStatus> {
  try {
    return parseShow(svc, await runCommand(svc, 'status'));
  } catch (e) {
    return unknownStatus(svc, errorText(e));
  }
}

// --- Mock backend (local development without systemd) ---

const MOCK_UNITS: ManagedService[] = [
  { name: 'enrgdaq', unit: 'enrgdaq.service', owner: 'daq' },
  { name: 'enrgdaq-miniserve', unit: 'enrgdaq-miniserve.service', owner: 'daq' },
  { name: 'enrgdocdb', unit: 'enrgdocdb.service', owner: 'webservice' },
  { name: 'website-backend', unit: 'website-backend.service', owner: 'webservice' },
  { name: 'nginx', unit: 'nginx.service', owner: 'system' },
];

const mockState = new Map<string, { active: boolean; since: string; pid: number }>();

function getMockStatus(svc: ManagedService): ServiceStatus {
  if (!mockState.has(svc.name)) {
    mockState.set(svc.name, {
      active: true,
      since: new Date().toISOString(),
      pid: 1000 + mockState.size,
    });
  }
  const s = mockState.get(svc.name)!;
  return {
    ...svc,
    description: `${svc.unit} (mock)`,
    loadState: 'loaded',
    activeState: s.active ? 'active' : 'inactive',
    subState: s.active ? 'running' : 'dead',
    mainPid: s.active ? s.pid : null,
    since: s.since,
  };
}

// --- Public API ---

export async function getServiceStatuses(): Promise<ServiceStatus[]> {
  if (isMock()) return MOCK_UNITS.map(getMockStatus);
  const services = await getManagedServices();
  return Promise.all(services.map(getStatus));
}

export async function findManagedService(
  name: string,
): Promise<ManagedService | null> {
  const list = isMock() ? MOCK_UNITS : await getManagedServices();
  return list.find((s) => s.name === name) ?? null;
}

export async function runServiceAction(
  name: string,
  action: ServiceAction,
): Promise<ServiceStatus> {
  const svc = await findManagedService(name);
  if (!svc) throw new Error(`Service "${name}" is not managed by this panel`);

  if (isMock()) {
    const prev = mockState.get(name);
    const active = action !== 'stop';
    mockState.set(name, {
      active,
      since: new Date().toISOString(),
      pid: active ? Math.floor(Math.random() * 90000) + 10000 : (prev?.pid ?? 0),
    });
    return getMockStatus(svc);
  }

  try {
    await runCommand(svc, action);
  } catch (e) {
    throw new Error(errorText(e));
  }
  return getStatus(svc);
}
