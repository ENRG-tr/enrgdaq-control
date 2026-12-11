'use client';

import React, { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import {
  API,
  type ServiceAction,
  type ServiceStatus,
} from '@/lib/api-client';

const POLL_INTERVAL_MS = 5000;

function stateBadge(s: ServiceStatus): { color: string; label: string } {
  if (s.error || s.activeState === 'unknown')
    return { color: 'secondary', label: 'unknown' };
  if (s.loadState === 'not-found')
    return { color: 'secondary', label: 'not found' };
  switch (s.activeState) {
    case 'active':
      return { color: 'success', label: s.subState || 'active' };
    case 'activating':
    case 'deactivating':
    case 'reloading':
      return { color: 'warning', label: s.activeState };
    case 'failed':
      return { color: 'danger', label: 'failed' };
    default:
      return { color: 'secondary', label: s.activeState };
  }
}

function formatSince(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const ago =
    days > 0
      ? `${days}d ${hours}h`
      : hours > 0
        ? `${hours}h ${mins}m`
        : `${mins}m ${diffSec % 60}s`;
  return `${d.toLocaleString()} (${ago} ago)`;
}

const ServiceStatusPanel = () => {
  const [services, setServices] = useState<ServiceStatus[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [pending, setPending] = useState<string | null>(null); // `${name}:${action}`
  const [confirm, setConfirm] = useState<{
    name: string;
    action: ServiceAction;
  } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setServices(await API.getServices());
      setLoadError(null);
    } catch (e: unknown) {
      const err = e as { response?: { data?: { error?: string } }; message?: string };
      setLoadError(err.response?.data?.error || err.message || 'Unknown error');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [refresh]);

  const runAction = async (name: string, action: ServiceAction) => {
    setConfirm(null);
    setPending(`${name}:${action}`);
    try {
      const updated = await API.runServiceAction(name, action);
      setServices((prev) => prev.map((s) => (s.name === name ? updated : s)));
      toast.success(`${name}: ${action} succeeded`);
    } catch (e: unknown) {
      const err = e as { response?: { data?: { error?: string } }; message?: string };
      if (!err.response && action !== 'start') {
        // Restarting nginx (or the auth service behind it) can drop this very
        // request even though the action went through, so re-check instead.
        toast(`${name}: connection interrupted during ${action}, re-checking status...`);
        setTimeout(refresh, 3000);
      } else {
        toast.error(
          `${name}: ${action} failed: ${err.response?.data?.error || err.message || 'Unknown error'}`,
        );
      }
    } finally {
      setPending(null);
      refresh();
    }
  };

  const confirmTarget = confirm
    ? services.find((s) => s.name === confirm.name)
    : undefined;

  const requestAction = (name: string, action: ServiceAction) => {
    // Stopping or restarting interrupts data taking, so ask first
    if (action === 'start') runAction(name, action);
    else setConfirm({ name, action });
  };

  const actionButton = (
    s: ServiceStatus,
    action: ServiceAction,
    icon: string,
    color: string,
    disabled: boolean,
  ) => {
    const busy = pending === `${s.name}:${action}`;
    return (
      <button
        className={`btn btn-sm btn-outline-${color}`}
        onClick={() => requestAction(s.name, action)}
        disabled={disabled || !!pending}
        title={`${action} ${s.name}`}
      >
        {busy ? (
          <span
            className="spinner-border spinner-border-sm"
            role="status"
            aria-hidden="true"
          ></span>
        ) : (
          <i className={`fa-solid ${icon}`}></i>
        )}
        <span className="ms-1 text-capitalize">{action}</span>
      </button>
    );
  };

  return (
    <div className="card mb-4 border-secondary bg-dark">
      <div className="card-header fw-bold bg-dark border-secondary d-flex justify-content-between align-items-center">
        <div>
          <i className="fa-solid fa-server me-2"></i>Services
        </div>
        <button
          className="btn btn-sm btn-outline-secondary text-light"
          onClick={refresh}
          title="Refresh"
        >
          <i className="fa-solid fa-arrows-rotate"></i>
        </button>
      </div>
      <div className="card-body p-0">
        {isLoading ? (
          <div className="text-muted p-3">Loading services...</div>
        ) : loadError ? (
          <div className="text-danger p-3">
            Failed to load services: {loadError}
          </div>
        ) : services.length === 0 ? (
          <div className="text-muted p-3">No services configured.</div>
        ) : (
          <div className="table-responsive">
            <table className="table table-dark table-hover align-middle mb-0">
              <thead>
                <tr>
                  <th>Service</th>
                  <th>Account</th>
                  <th>Status</th>
                  <th>PID</th>
                  <th>Since</th>
                  <th className="text-end">Actions</th>
                </tr>
              </thead>
              <tbody>
                {services.map((s) => {
                  const badge = stateBadge(s);
                  const isActive = s.activeState === 'active';
                  const unavailable =
                    !!s.error || s.loadState === 'not-found';
                  return (
                    <tr key={s.name}>
                      <td>
                        <div className="fw-semibold text-info">{s.unit}</div>
                        <div className="small text-muted">
                          {s.error ? (
                            <span className="text-danger">{s.error}</span>
                          ) : (
                            s.description
                          )}
                        </div>
                      </td>
                      <td>
                        <span className="badge bg-dark border border-secondary text-light">
                          {s.owner}
                        </span>
                      </td>
                      <td>
                        <span className={`badge bg-${badge.color}`}>
                          {badge.label}
                        </span>
                      </td>
                      <td className="font-monospace small">
                        {s.mainPid ?? '—'}
                      </td>
                      <td className="small text-muted">
                        {formatSince(s.since)}
                      </td>
                      <td className="text-end">
                        <div className="btn-group">
                          {actionButton(
                            s,
                            'start',
                            'fa-play',
                            'success',
                            unavailable || isActive,
                          )}
                          {actionButton(
                            s,
                            'restart',
                            'fa-rotate-right',
                            'warning',
                            unavailable,
                          )}
                          {actionButton(
                            s,
                            'stop',
                            'fa-stop',
                            'danger',
                            unavailable || !isActive,
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {confirm && (
        <div
          className="modal d-block"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirm(null);
          }}
          style={{ backgroundColor: 'rgba(0, 0, 0, 0.7)', zIndex: 1055 }}
        >
          <div className="modal-dialog modal-dialog-centered">
            <div className="modal-content bg-dark text-light border-secondary">
              <div className="modal-header border-secondary">
                <h5 className="modal-title">
                  <span className="text-capitalize">{confirm.action}</span>{' '}
                  {confirmTarget?.unit ?? confirm.name}?
                </h5>
                <button
                  type="button"
                  className="btn-close btn-close-white"
                  onClick={() => setConfirm(null)}
                ></button>
              </div>
              <div className="modal-body">
                <i className="fa-solid fa-triangle-exclamation text-warning me-2"></i>
                This will {confirm.action} the{' '}
                <code>{confirmTarget?.unit ?? confirm.name}</code> service
                {confirmTarget ? ` (account: ${confirmTarget.owner})` : ''}.{' '}
                {confirm.name.startsWith('enrgdaq')
                  ? 'Any running DAQ jobs on it will be interrupted.'
                  : 'It will be unavailable until it is running again.'}
                {confirm.name === 'nginx' && (
                  <div className="text-warning small mt-2">
                    All websites on this server, including this panel, go
                    through nginx and will be briefly unreachable.
                  </div>
                )}
              </div>
              <div className="modal-footer border-secondary">
                <button
                  className="btn btn-outline-secondary"
                  onClick={() => setConfirm(null)}
                >
                  Cancel
                </button>
                <button
                  className={`btn btn-${confirm.action === 'stop' ? 'danger' : 'warning'} text-capitalize`}
                  onClick={() => runAction(confirm.name, confirm.action)}
                >
                  {confirm.action}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ServiceStatusPanel;
