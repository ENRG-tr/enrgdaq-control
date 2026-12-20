'use client';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useStore } from '@/lib/store';
import {
  API,
  type AggregatedParameter,
} from '@/lib/api-client';
import { formatChannelMask, type ChannelMaskInfo } from '@/lib/channel-mask';
import toast from 'react-hot-toast';
import { RunRow } from './RunRow';
import { formatDate } from '@/lib/date-utils';

type TimerMode = 'none' | 'duration' | 'datetime';
type RunSortOrder = 'newest' | 'oldest' | 'id-desc' | 'id-asc';
type PollingTimestamp = Date | string | number | null | undefined;
type StoreWithPollingTimestamp = Omit<
  ReturnType<typeof useStore.getState>,
  'lastUpdatedAt' | 'pollingError'
> & {
  lastUpdatedAt?: PollingTimestamp;
  pollingError?: string | null;
};

const RunDashboard = () => {
  const {
    runs,
    activeRun,
    startRun,
    stopRun,
    deleteRun,
    fetchRuns,
    selectedClient,
    clientOnline,
    clients,
    selectClient,
    runTypes,
    fetchRunTypes,
    runsTotal,
    runsPage,
    runsLimit,
    setRunsPage,
    isAdmin,
    canControlRuns,
    checkAuthStatus,
  } = useStore();

  // The polling store may expose a freshness timestamp. Keep a local
  // fallback for stores that do not.
  const pollingTimestamp = useStore(
    (state) => (state as StoreWithPollingTimestamp).lastUpdatedAt ?? null,
  );
  const hasPollingTimestamp = useStore((state) =>
    Object.prototype.hasOwnProperty.call(state, 'lastUpdatedAt'),
  );
  const pollingError = useStore(
    (state) => (state as StoreWithPollingTimestamp).pollingError ?? null,
  );

  const [description, setDescription] = useState('');
  const [selectedRunTypeId, setSelectedRunTypeId] = useState<number | ''>('');
  const [isStarting, setIsStarting] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [deletingRunId, setDeletingRunId] = useState<number | null>(null);
  const [isLoadingRunTypes, setIsLoadingRunTypes] = useState(true);
  const [showStopConfirm, setShowStopConfirm] = useState(false);
  const [stopConfirmation, setStopConfirmation] = useState('');
  const [isExporting, setIsExporting] = useState(false);

  // Run history controls operate on the page already held by the store.
  const [runHistorySearch, setRunHistorySearch] = useState('');
  const [runStatusFilter, setRunStatusFilter] = useState('all');
  const [runSortOrder, setRunSortOrder] = useState<RunSortOrder>('newest');
  const [isLoadingRuns, setIsLoadingRuns] = useState(true);
  const [localRunsUpdatedAt, setLocalRunsUpdatedAt] = useState<number | null>(
    null,
  );
  const pendingRunsPage = useRef<number | null>(null);
  const previousRuns = useRef(runs);

  const handleExportExcel = async () => {
    setIsExporting(true);
    const toastId = toast.loading('Exporting runs history to Excel...');
    try {
      await API.exportRunsToExcel();
      toast.success('Runs history exported to Excel successfully!', {
        id: toastId,
      });
    } catch (e: any) {
      console.error('Failed to export runs to Excel:', e);
      toast.error('Failed to export runs to Excel', { id: toastId });
    } finally {
      setIsExporting(false);
    }
  };

  // Parameter state (aggregated from templates)

  const [parameters, setParameters] = useState<AggregatedParameter[]>([]);
  const [parameterValues, setParameterValues] = useState<
    Record<string, string>
  >({});
  const [loadingParams, setLoadingParams] = useState(false);

  // Channel selection (overrides channel_enable_mask in the run templates)
  const [channelInfo, setChannelInfo] = useState<ChannelMaskInfo | null>(null);
  const [channelMask, setChannelMask] = useState(0);

  // Timer state
  const [timerMode, setTimerMode] = useState<TimerMode>('none');
  const [durationHours, setDurationHours] = useState<number>(0);
  const [durationMinutes, setDurationMinutes] = useState<number>(0);
  const [scheduledDateTime, setScheduledDateTime] = useState<string>('');

  // Live countdown state
  const [countdown, setCountdown] = useState<string | null>(null);

  // Calculate scheduled end time based on timer mode
  const calculateScheduledEndTime = useCallback((): Date | null => {
    if (timerMode === 'none') return null;

    if (timerMode === 'duration') {
      const totalMinutes = durationHours * 60 + durationMinutes;
      if (totalMinutes <= 0) return null;
      const endTime = new Date();
      endTime.setMinutes(endTime.getMinutes() + totalMinutes);
      return endTime;
    }

    if (timerMode === 'datetime' && scheduledDateTime) {
      const endTime = new Date(scheduledDateTime);
      if (endTime <= new Date()) {
        toast.error('Scheduled end time must be in the future');
        return null;
      }
      return endTime;
    }

    return null;
  }, [timerMode, durationHours, durationMinutes, scheduledDateTime]);

  useEffect(() => {
    fetchRunTypes().finally(() => setIsLoadingRunTypes(false));
    checkAuthStatus();
  }, [fetchRunTypes, checkAuthStatus]);

  // GlobalPoller normally fills this store. Use its freshness state when it
  // is available, with a direct request as a fallback for older store shapes.
  useEffect(() => {
    let isMounted = true;
    const timestampIsSet =
      pollingTimestamp !== null &&
      pollingTimestamp !== undefined &&
      pollingTimestamp !== 0 &&
      pollingTimestamp !== '';

    if (hasPollingTimestamp) {
      if (timestampIsSet || pollingError) {
        setIsLoadingRuns(false);
      }
      return () => {
        isMounted = false;
      };
    }

    setIsLoadingRuns(true);
    void fetchRuns().finally(() => {
      if (isMounted) {
        setIsLoadingRuns(false);
        setLocalRunsUpdatedAt(Date.now());
      }
    });

    return () => {
      isMounted = false;
    };
  }, [fetchRuns, hasPollingTimestamp, pollingError, pollingTimestamp]);

  // A page change is initiated by the store action and does not return its
  // request promise. Detect the new array snapshot to end the page spinner.
  useEffect(() => {
    if (runs === previousRuns.current) return;

    previousRuns.current = runs;
    setLocalRunsUpdatedAt(Date.now());
    if (pendingRunsPage.current === runsPage) {
      pendingRunsPage.current = null;
      setIsLoadingRuns(false);
    }
  }, [runs, runsPage]);

  // Fetch aggregated parameters when run type changes
  useEffect(() => {
    if (selectedRunTypeId === '') {
      setParameters([]);
      setParameterValues({});
      return;
    }

    const loadParameters = async () => {
      setLoadingParams(true);
      try {
        const params = await API.getAggregatedParametersForRunType(
          Number(selectedRunTypeId),
        );
        setParameters(params);
        // Initialize values with run type default > template default > empty
        const initialValues: Record<string, string> = {};
        for (const param of params) {
          initialValues[param.name] =
            param.runTypeDefault || param.defaultValue || '';
        }
        setParameterValues(initialValues);
      } catch (e) {
        console.error('Failed to fetch parameters:', e);
        setParameters([]);
      } finally {
        setLoadingParams(false);
      }
    };

    loadParameters();
  }, [selectedRunTypeId]);

  // Fetch channel selection info when run type changes
  useEffect(() => {
    setChannelInfo(null);
    if (selectedRunTypeId === '') return;

    let cancelled = false;
    API.getChannelMaskInfo(Number(selectedRunTypeId))
      .then((info) => {
        if (cancelled) return;
        setChannelInfo(info);
        // Start from the template's mask, or all channels if it has none
        setChannelMask(info.mask ?? 2 ** info.channelCount - 1);
      })
      .catch((e) => console.error('Failed to fetch channel info:', e));
    return () => {
      cancelled = true;
    };
  }, [selectedRunTypeId]);

  const toggleChannel = (channel: number) => {
    setChannelMask((prev) => prev ^ (2 ** channel));
  };

  const availableRunTypes = React.useMemo(
    () => runTypes.filter((runType) => !runType.disabled),
    [runTypes],
  );
  const activeRunType = availableRunTypes.find(
    (rt) =>
      rt.id === (selectedRunTypeId === '' ? -1 : Number(selectedRunTypeId)),
  );

  const filteredClients = React.useMemo(() => {
    if (
      !activeRunType ||
      !activeRunType.requiredTags ||
      activeRunType.requiredTags.length === 0
    ) {
      return clients;
    }
    console.log(activeRunType.requiredTags, clients);
    return clients.filter((c) => {
      return activeRunType.requiredTags!.every((tag) => c.tags.includes(tag));
    });
  }, [clients, activeRunType]);

  // Update selectedClient when filteredClients changes and current selection is invalid
  useEffect(() => {
    if (filteredClients.length === 0) return;

    const isCurrentClientValid = filteredClients.some(
      (c) => c.id === selectedClient,
    );
    if (!isCurrentClientValid) {
      selectClient(filteredClients[0].id);
    }
  }, [filteredClients, selectedClient, selectClient]);

  const handleStart = async () => {
    if (!description || !activeRunType) return;

    // Validate required parameters
    for (const param of parameters) {
      if (param.required && !parameterValues[param.name]) {
        toast.error(`Please fill in required parameter: ${param.displayName}`);
        return;
      }
    }

    if (channelInfo?.supported && channelMask === 0) {
      toast.error('Please select at least one channel');
      return;
    }

    // Calculate scheduled end time
    const scheduledEndTime = calculateScheduledEndTime();

    // Validate timer mode has valid values
    if (timerMode === 'duration' && durationHours * 60 + durationMinutes <= 0) {
      toast.error('Please set a valid duration (hours or minutes)');
      return;
    }
    if (timerMode === 'datetime' && !scheduledDateTime) {
      toast.error('Please select a valid date and time');
      return;
    }

    setIsStarting(true);
    try {
      await startRun(
        description,
        selectedRunTypeId ? Number(selectedRunTypeId) : undefined,
        parameterValues,
        scheduledEndTime,
        channelInfo?.supported ? channelMask : undefined,
      );
      setDescription('');
      setParameterValues({});
      // Reset timer state
      setTimerMode('none');
      setDurationHours(0);
      setDurationMinutes(0);
      setScheduledDateTime('');
      toast.success('Acquisition started successfully');
    } catch (e: unknown) {
      const error = e as { message?: string };
      console.error('Failed to start run:', e);
      toast.error('Failed to start run: ' + (error.message || 'Unknown error'));
    } finally {
      setIsStarting(false);
    }
  };

  // Countdown timer effect for active runs with scheduled end time
  const stopTriggered = useRef(false);
  useEffect(() => {
    if (!activeRun?.scheduledEndTime) {
      setCountdown(null);
      stopTriggered.current = false;
      return;
    }

    // Reset stop flag when scheduledEndTime changes
    stopTriggered.current = false;

    const updateCountdown = () => {
      const now = new Date();
      const endTime = new Date(activeRun.scheduledEndTime!);
      const diff = endTime.getTime() - now.getTime();

      if (diff <= 0) {
        setCountdown('Time up! Stopping...');
        // Actually stop the run when the countdown reaches zero.
        // Uses a ref to prevent duplicate stop calls.
        if (!stopTriggered.current && activeRun) {
          stopTriggered.current = true;
          stopRun().catch((e) =>
            console.error('Failed to stop run from countdown:', e),
          );
        }
        return;
      }

      const hours = Math.floor(diff / (1000 * 60 * 60));
      const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      const seconds = Math.floor((diff % (1000 * 60)) / 1000);

      if (hours > 0) {
        setCountdown(`${hours}h ${minutes}m ${seconds}s remaining`);
      } else if (minutes > 0) {
        setCountdown(`${minutes}m ${seconds}s remaining`);
      } else {
        setCountdown(`${seconds}s remaining`);
      }
    };

    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);
    return () => clearInterval(interval);
  }, [activeRun?.scheduledEndTime, activeRun, stopRun]);

  const requestStop = () => {
    if (!activeRun) return;
    setStopConfirmation('');
    setShowStopConfirm(true);
  };

  const handleStop = async () => {
    if (!activeRun) return;
    setIsStopping(true);
    try {
      await stopRun();
      toast.success(`Run #${activeRun.id} stopped successfully`);
      setShowStopConfirm(false);
    } catch (e: unknown) {
      const error = e as { message?: string };
      console.error('Failed to stop run:', e);
      toast.error('Failed to stop run: ' + (error.message || 'Unknown error'));
    } finally {
      setIsStopping(false);
    }
  };

  const handleDelete = async (runId: number, status: string) => {
    if (!isAdmin) {
      toast.error('Only administrators can delete runs.');
      return;
    }
    if (status === 'RUNNING') {
      toast.error('Cannot delete a running run. Please stop it first.');
      return;
    }
    if (!window.confirm(`Are you sure you want to delete run #${runId}?`)) {
      return;
    }
    setDeletingRunId(runId);
    try {
      await deleteRun(runId);
      toast.success(`Run #${runId} deleted successfully`);
    } catch (e: unknown) {
      const error = e as { message?: string };
      console.error('Failed to delete run:', e);
      toast.error(
        'Failed to delete run: ' + (error.message || 'Unknown error'),
      );
    } finally {
      setDeletingRunId(null);
    }
  };

  const getRunTypeName = (typeId: number | null) => {
    if (!typeId) return '-';
    return runTypes.find((rt) => rt.id === typeId)?.name || 'Unknown';
  };

  const runStatusOptions = React.useMemo(() => {
    const commonStatuses = [
      'RUNNING',
      'PENDING',
      'COMPLETED',
      'STOPPED',
      'FAILED',
    ];
    return Array.from(
      new Set([...commonStatuses, ...runs.map((run) => run.status)]),
    );
  }, [runs]);

  const filteredRuns = React.useMemo(() => {
    const query = runHistorySearch.trim().toLowerCase();
    const matchingRuns = runs.filter((run) => {
      if (runStatusFilter !== 'all' && run.status !== runStatusFilter) {
        return false;
      }

      if (!query) return true;

      const searchableText = [
        run.id,
        run.description,
        run.status,
        run.clientId,
        getRunTypeName(run.runTypeId),
      ]
        .filter((value) => value !== null && value !== undefined)
        .join(' ')
        .toLowerCase();
      return searchableText.includes(query);
    });

    return matchingRuns.sort((first, second) => {
      if (runSortOrder === 'id-desc') return second.id - first.id;
      if (runSortOrder === 'id-asc') return first.id - second.id;

      const firstStart = new Date(first.startTime).getTime();
      const secondStart = new Date(second.startTime).getTime();
      return runSortOrder === 'oldest'
        ? firstStart - secondStart || first.id - second.id
        : secondStart - firstStart || second.id - first.id;
    });
  }, [runs, runHistorySearch, runStatusFilter, runSortOrder, runTypes]);

  const runFiltersActive =
    runHistorySearch.trim().length > 0 || runStatusFilter !== 'all';
  const lastRunsUpdate =
    pollingTimestamp === null ||
    pollingTimestamp === undefined ||
    pollingTimestamp === 0 ||
    pollingTimestamp === ''
      ? localRunsUpdatedAt
      : pollingTimestamp;

  const handleRunsPageChange = (page: number) => {
    const pageCount = Math.ceil(runsTotal / runsLimit);
    if (
      isLoadingRuns ||
      page < 1 ||
      page > pageCount ||
      page === runsPage
    ) {
      return;
    }

    pendingRunsPage.current = page;
    setIsLoadingRuns(true);
    setRunsPage(page);
  };

  const formatDuration = (
    start: Date | string,
    end: Date | string | null | undefined,
  ) => {
    const startTime = new Date(start).getTime();
    const endTime = end ? new Date(end).getTime() : new Date().getTime();
    const diff = Math.max(0, endTime - startTime);

    const hours = Math.floor(diff / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((diff % (1000 * 60)) / 1000);

    return `${hours}h ${minutes}m ${seconds}s`;
  };

  const handleParameterChange = (paramName: string, value: string) => {
    setParameterValues((prev) => ({
      ...prev,
      [paramName]: value,
    }));
  };

  return (
    <div className="container-fluid h-100 overflow-auto p-4">
      {/* Top Bar: Client Selector */}
      <div className="d-flex justify-content-between align-items-center mb-5">
        <h2 className="fw-bold text-light mb-0">
          <i className="fa-solid fa-chart-line me-3"></i>Run Dashboard
        </h2>
        <div className="d-flex align-items-center bg-dark border border-secondary rounded px-3 py-2">
          <span className="text-muted me-2">Target Node:</span>
          <select
            className="form-select form-select-sm bg-dark text-light border-0"
            style={{ width: 'auto', boxShadow: 'none' }}
            value={selectedClient || ''}
            onChange={(e) => selectClient(e.target.value)}
          >
            {filteredClients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.id}
              </option>
            ))}
          </select>
          <div
            className={`ms-3 status-dot ${
              clientOnline ? 'status-online' : 'status-offline'
            }`}
          ></div>
        </div>
      </div>

      <div className="row g-4 mb-5">
        {/* Status Card */}
        <div className="col-lg-6">
          <div
            className={`card h-100 border-2 bg-dark ${
              activeRun ? 'border-success' : 'border-secondary'
            }`}
          >
            <div className="card-body p-4 p-xl-5 d-flex flex-column">
              {activeRun ? (
                <div className="text-center h-100 d-flex flex-column justify-content-center">
                  <div className="mb-4">
                    <div className="display-4 text-success mb-2">
                      <i className="fa-solid fa-heart-pulse fa-beat"></i>
                    </div>
                    <h4
                      className="text-success fw-bold tracking-widest mb-0"
                      style={{ letterSpacing: '2px' }}
                    >
                      ACQUISITION ACTIVE
                    </h4>
                  </div>

                  {/* Run Details Grid */}
                  <div className="bg-body-tertiary bg-opacity-10 rounded-3 p-3 mb-4 border border-secondary border-opacity-50 text-start">
                    <div className="row g-3">
                      <div className="col-6">
                        <span className="text-muted small d-block text-uppercase fw-semibold mb-1">
                          Run ID
                        </span>
                        <span className="fs-5 text-light fw-bold">
                          #{activeRun.id}
                        </span>
                      </div>
                      <div className="col-6">
                        <span className="text-muted small d-block text-uppercase fw-semibold mb-1">
                          Type
                        </span>
                        <span className="badge bg-secondary fs-6">
                          {getRunTypeName(activeRun.runTypeId)}
                        </span>
                      </div>
                      <div className="col-12 mt-3 text-break">
                        <span className="text-muted small d-block text-uppercase fw-semibold mb-1">
                          Description
                        </span>
                        <span className="text-light fs-6">
                          {activeRun.description || (
                            <span className="text-muted fst-italic">
                              No description
                            </span>
                          )}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Timer Info Box */}
                  {(countdown || activeRun.scheduledEndTime) && (
                    <div className="bg-warning bg-opacity-10 rounded-3 p-3 mb-4 border border-warning border-opacity-25">
                      {countdown && (
                        <div className="fs-5 text-warning fw-bold mb-1 d-flex justify-content-center align-items-center">
                          <i className="fa-regular fa-clock me-2"></i>
                          <span>{countdown}</span>
                        </div>
                      )}
                      {activeRun.scheduledEndTime && (
                        <div className="text-warning text-opacity-75 small mt-2">
                          <i className="fa-solid fa-calendar-check me-1"></i>
                          Stops at: {formatDate(activeRun.scheduledEndTime)}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="mt-auto pt-3">
                    <button
                      onClick={requestStop}
                      className="btn btn-danger btn-lg w-100 py-3 fw-bold text-uppercase d-flex justify-content-center align-items-center gap-2 shadow-sm hover-shadow"
                      disabled={isStopping || !canControlRuns}
                      style={{ letterSpacing: '1px' }}
                    >
                      {isStopping ? (
                        <>
                          <span
                            className="spinner-border spinner-border-sm me-2"
                            role="status"
                            aria-hidden="true"
                          ></span>
                          Stopping...
                        </>
                      ) : (
                        <>
                          <i className="fa-solid fa-stop"></i> Stop Run
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="display-1 text-muted mb-3 opacity-25">
                    <i className="fa-solid fa-wave-square"></i>
                  </div>
                  <h3 className="text-muted">System Idle</h3>
                  <p className="text-muted small">
                    Ready for new acquisition configuration.
                  </p>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Control Card */}
        <div className="col-lg-6">
          <div className="card h-100 border-secondary bg-dark">
            <div className="card-header fw-bold py-3">
              <i className="fa-solid fa-play me-2"></i>Start New Acquisition
            </div>
            <div className="card-body p-4">
              <div className="mb-4">
                <label className="form-label text-muted">Run Type</label>
                <select
                  className="form-select form-select-lg bg-dark text-light border-secondary"
                  value={selectedRunTypeId}
                  onChange={(e) =>
                    setSelectedRunTypeId(
                      e.target.value === '' ? '' : Number(e.target.value),
                    )
                  }
                  disabled={
                    !!activeRun ||
                    !clientOnline ||
                    !canControlRuns ||
                    isLoadingRunTypes
                  }
                >
                  <option value="" disabled>
                    {isLoadingRunTypes
                      ? 'Loading run types...'
                      : '-- Select Run Type --'}
                  </option>
                  {availableRunTypes.map((rt) => (
                    <option key={rt.id} value={rt.id}>
                      {rt.name}
                    </option>
                  ))}
                </select>
                <div className="form-text">
                  {isLoadingRunTypes ? (
                    <span>
                      <span className="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>
                      Loading run types...
                    </span>
                  ) : (
                    'Select a run type to use specific templates.'
                  )}
                </div>
              </div>

              <div className="mb-4">
                <label className="form-label text-muted">
                  Experiment Description
                </label>
                <input
                  type="text"
                  className="form-control form-control-lg bg-dark text-light border-secondary"
                  placeholder="e.g. Cosmic Ray Calibration Run 1"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  disabled={!!activeRun || !clientOnline || !canControlRuns}
                />
                <div className="form-text">
                  This will be stored in the PostgreSQL runs table.
                </div>
              </div>

              {/* Parameter Inputs */}
              {loadingParams && (
                <div className="text-muted small mb-3">
                  <span className="spinner-border spinner-border-sm me-2"></span>
                  Loading parameters...
                </div>
              )}
              {parameters.length > 0 && (
                <div className="mb-4 p-3 border border-secondary rounded">
                  <label className="form-label text-info fw-bold mb-3">
                    <i className="fa-solid fa-sliders me-2"></i>Run Parameters
                  </label>
                  {parameters.map((param) => (
                    <div key={param.id} className="mb-3">
                      <label className="form-label text-muted small">
                        {param.displayName}
                        {param.required && (
                          <span className="text-danger ms-1">*</span>
                        )}
                      </label>
                      {param.type === 'bool' ? (
                        <select
                          className="form-select bg-dark text-light border-secondary"
                          value={parameterValues[param.name] || ''}
                          onChange={(e) =>
                            handleParameterChange(param.name, e.target.value)
                          }
                          disabled={
                            !!activeRun || !clientOnline || !canControlRuns
                          }
                        >
                          <option value="">-- Select --</option>
                          <option value="true">True</option>
                          <option value="false">False</option>
                        </select>
                      ) : (
                        <input
                          type={
                            param.type === 'int' || param.type === 'float'
                              ? 'number'
                              : 'text'
                          }
                          step={param.type === 'float' ? '0.01' : undefined}
                          className="form-control bg-dark text-light border-secondary"
                          placeholder={
                            param.defaultValue || `Enter ${param.displayName}`
                          }
                          value={parameterValues[param.name] || ''}
                          onChange={(e) =>
                            handleParameterChange(param.name, e.target.value)
                          }
                          disabled={
                            !!activeRun || !clientOnline || !canControlRuns
                          }
                        />
                      )}
                      <div className="form-text">
                        Use <code>{`{${param.name.toUpperCase()}}`}</code> in
                        templates
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Channel Selection */}
              {channelInfo?.supported && (
                <div className="mb-4 p-3 border border-secondary rounded">
                  <div className="d-flex justify-content-between align-items-center mb-3">
                    <label className="form-label text-success fw-bold mb-0">
                      <i className="fa-solid fa-microchip me-2"></i>Channels
                    </label>
                    <div className="btn-group btn-group-sm">
                      <button
                        type="button"
                        className="btn btn-outline-secondary"
                        onClick={() =>
                          setChannelMask(2 ** channelInfo.channelCount - 1)
                        }
                        disabled={!!activeRun || !clientOnline || !canControlRuns}
                      >
                        All
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline-secondary"
                        onClick={() => setChannelMask(0)}
                        disabled={!!activeRun || !clientOnline || !canControlRuns}
                      >
                        None
                      </button>
                    </div>
                  </div>
                  <div className="d-flex flex-wrap gap-2">
                    {Array.from(
                      { length: channelInfo.channelCount },
                      (_, ch) => {
                        const enabled = Math.floor(channelMask / 2 ** ch) % 2 === 1;
                        return (
                          <button
                            key={ch}
                            type="button"
                            className={`btn ${
                              enabled ? 'btn-success' : 'btn-outline-secondary'
                            }`}
                            style={{ minWidth: '4.5rem' }}
                            aria-pressed={enabled}
                            onClick={() => toggleChannel(ch)}
                            disabled={
                              !!activeRun || !clientOnline || !canControlRuns
                            }
                          >
                            CH{ch}
                          </button>
                        );
                      },
                    )}
                  </div>
                  <div className="form-text">
                    Sets <code>channel_enable_mask</code> ={' '}
                    <code>
                      {formatChannelMask(channelMask, channelInfo.channelCount)}
                    </code>{' '}
                    for this run.
                  </div>
                </div>
              )}

              {/* Timer Configuration */}
              <div className="mb-4 p-3 border border-secondary rounded">
                <label className="form-label text-warning fw-bold mb-3">
                  <i className="fa-solid fa-stopwatch me-2"></i>Run Timer
                  (Optional)
                </label>

                {/* Timer Mode Selection */}
                <div className="btn-group w-100 mb-3" role="group">
                  <button
                    type="button"
                    className={`btn ${
                      timerMode === 'none'
                        ? 'btn-warning'
                        : 'btn-outline-secondary'
                    }`}
                    onClick={() => setTimerMode('none')}
                    disabled={!!activeRun || !clientOnline || !canControlRuns}
                  >
                    <i className="fa-solid fa-infinity me-1"></i> No Limit
                  </button>
                  <button
                    type="button"
                    className={`btn ${
                      timerMode === 'duration'
                        ? 'btn-warning'
                        : 'btn-outline-secondary'
                    }`}
                    onClick={() => setTimerMode('duration')}
                    disabled={!!activeRun || !clientOnline || !canControlRuns}
                  >
                    <i className="fa-solid fa-hourglass-half me-1"></i> Duration
                  </button>
                  <button
                    type="button"
                    className={`btn ${
                      timerMode === 'datetime'
                        ? 'btn-warning'
                        : 'btn-outline-secondary'
                    }`}
                    onClick={() => setTimerMode('datetime')}
                    disabled={!!activeRun || !clientOnline}
                  >
                    <i className="fa-solid fa-calendar-check me-1"></i> Stop At
                  </button>
                </div>

                {/* Duration Inputs */}
                {timerMode === 'duration' && (
                  <div className="row g-2">
                    <div className="col-6">
                      <label className="form-label text-muted small">
                        Hours
                      </label>
                      <input
                        type="number"
                        min="0"
                        max="999"
                        className="form-control bg-dark text-light border-secondary"
                        value={durationHours}
                        onChange={(e) =>
                          setDurationHours(
                            Math.max(0, parseInt(e.target.value) || 0),
                          )
                        }
                        disabled={
                          !!activeRun || !clientOnline || !canControlRuns
                        }
                      />
                    </div>
                    <div className="col-6">
                      <label className="form-label text-muted small">
                        Minutes
                      </label>
                      <input
                        type="number"
                        min="0"
                        max="59"
                        className="form-control bg-dark text-light border-secondary"
                        value={durationMinutes}
                        onChange={(e) =>
                          setDurationMinutes(
                            Math.min(
                              59,
                              Math.max(0, parseInt(e.target.value) || 0),
                            ),
                          )
                        }
                        disabled={
                          !!activeRun || !clientOnline || !canControlRuns
                        }
                      />
                    </div>
                    <div className="col-12">
                      <div className="form-text">
                        Run will automatically stop after{' '}
                        {durationHours > 0 ? `${durationHours}h ` : ''}
                        {durationMinutes > 0
                          ? `${durationMinutes}m`
                          : durationHours === 0
                            ? 'set a duration'
                            : ''}
                      </div>
                    </div>
                  </div>
                )}

                {/* Datetime Input */}
                {timerMode === 'datetime' && (
                  <div>
                    <label className="form-label text-muted small">
                      Stop at Date/Time
                    </label>
                    <input
                      type="datetime-local"
                      className="form-control bg-dark text-light border-secondary"
                      value={scheduledDateTime}
                      onChange={(e) => setScheduledDateTime(e.target.value)}
                      disabled={!!activeRun || !clientOnline || !canControlRuns}
                    />
                    <div className="form-text">
                      Run will automatically stop at the specified date and
                      time.
                    </div>
                  </div>
                )}

                {timerMode === 'none' && (
                  <div className="form-text">
                    Run will continue until manually stopped.
                  </div>
                )}
              </div>

              <div className="alert alert-info border-info d-flex align-items-center">
                <i className="fa-solid fa-info-circle fa-2x me-3"></i>
                <div>
                  {activeRunType ? (
                    <>
                      <p className="mb-1">
                        <strong>{activeRunType.name}</strong>
                      </p>
                      {activeRunType.description ||
                        'No description available for this run type.'}
                    </>
                  ) : (
                    <>Please select a run type to view its description.</>
                  )}
                </div>
              </div>

              <button
                onClick={handleStart}
                disabled={
                  !!activeRun ||
                  !clientOnline ||
                  !description ||
                  isStarting ||
                  !selectedRunTypeId ||
                  !activeRunType ||
                  !canControlRuns
                }
                className="btn btn-primary btn-lg w-100 mt-3"
              >
                {isStarting ? (
                  <>
                    <span
                      className="spinner-border spinner-border-sm me-2"
                      role="status"
                      aria-hidden="true"
                    ></span>
                    Initializing...
                  </>
                ) : (
                  'START RUN'
                )}
              </button>
              {!clientOnline && (
                <div className="text-danger mt-2 text-center small">
                  Supervisor Offline
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* History Table */}
      <div className="card border-secondary bg-dark">
        <div className="card-header fw-bold d-flex justify-content-between align-items-center flex-wrap gap-2">
          <span>
            <i className="fa-solid fa-clock-rotate-left me-2"></i>Run History
          </span>
          <div className="d-flex align-items-center gap-2 flex-wrap justify-content-end">
            {lastRunsUpdate && (
              <span
                className="text-muted small d-none d-md-inline"
                title={`Run history updated ${formatDate(lastRunsUpdate)}`}
                aria-live="polite"
              >
                <i className="fa-solid fa-rotate me-1"></i>
                Updated {formatDate(lastRunsUpdate)}
              </span>
            )}
            <button
              className="btn btn-sm btn-outline-success d-flex align-items-center"
              onClick={handleExportExcel}
              disabled={isExporting}
              title="Export all runs with full details to Excel (.xlsx)"
            >
              {isExporting ? (
                <>
                  <span
                    className="spinner-border spinner-border-sm me-1"
                    role="status"
                    aria-hidden="true"
                  ></span>
                  Exporting...
                </>
              ) : (
                <>
                  <i className="fa-solid fa-file-excel me-1"></i>
                  Export to Excel
                </>
              )}
            </button>
            <span className="badge bg-secondary">{runsTotal} Runs</span>
          </div>
        </div>
        <div className="card-body p-0">
          <div className="p-3 border-bottom border-secondary">
            <div className="row g-2 align-items-end">
              <div className="col-12 col-lg-5">
                <label
                  htmlFor="run-history-search"
                  className="form-label text-muted small mb-1"
                >
                  Search runs
                </label>
                <div className="input-group input-group-sm">
                  <span className="input-group-text bg-dark text-muted border-secondary">
                    <i className="fa-solid fa-magnifying-glass"></i>
                  </span>
                  <input
                    id="run-history-search"
                    type="search"
                    className="form-control bg-dark text-light border-secondary"
                    placeholder="ID, description, type, client..."
                    value={runHistorySearch}
                    onChange={(event) =>
                      setRunHistorySearch(event.target.value)
                    }
                  />
                </div>
              </div>
              <div className="col-6 col-lg-3">
                <label
                  htmlFor="run-status-filter"
                  className="form-label text-muted small mb-1"
                >
                  Status
                </label>
                <select
                  id="run-status-filter"
                  className="form-select form-select-sm bg-dark text-light border-secondary"
                  value={runStatusFilter}
                  onChange={(event) => setRunStatusFilter(event.target.value)}
                >
                  <option value="all">All statuses</option>
                  {runStatusOptions.map((status) => (
                    <option key={status} value={status}>
                      {status}
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-6 col-lg-3">
                <label
                  htmlFor="run-sort-order"
                  className="form-label text-muted small mb-1"
                >
                  Sort by
                </label>
                <select
                  id="run-sort-order"
                  className="form-select form-select-sm bg-dark text-light border-secondary"
                  value={runSortOrder}
                  onChange={(event) =>
                    setRunSortOrder(event.target.value as RunSortOrder)
                  }
                >
                  <option value="newest">Newest first</option>
                  <option value="oldest">Oldest first</option>
                  <option value="id-desc">Run ID (high to low)</option>
                  <option value="id-asc">Run ID (low to high)</option>
                </select>
              </div>
              <div className="col-12 col-lg-1 d-flex">
                <button
                  type="button"
                  className="btn btn-sm btn-outline-secondary w-100"
                  onClick={() => {
                    setRunHistorySearch('');
                    setRunStatusFilter('all');
                    setRunSortOrder('newest');
                  }}
                  disabled={!runFiltersActive && runSortOrder === 'newest'}
                  title="Clear run history filters"
                >
                  <i className="fa-solid fa-xmark me-1"></i>Clear
                </button>
              </div>
            </div>
            <div className="text-muted small mt-2" aria-live="polite">
              {isLoadingRuns ? (
                <>
                  <span
                    className="spinner-border spinner-border-sm me-1"
                    role="status"
                    aria-hidden="true"
                  ></span>
                  Loading run history...
                </>
              ) : (
                <>
                  Showing {filteredRuns.length} of {runs.length} runs on this
                  page
                  {runsTotal > runs.length && ` (${runsTotal} total)`}
                </>
              )}
            </div>
          </div>
          <table className="table table-dark table-hover mb-0">
            <thead>
              <tr>
                <th className="ps-4">ID</th>
                <th>Type</th>
                <th>Description</th>
                <th>Start Time</th>
                <th>End Time / Duration</th>
                <th>Status</th>
                <th className="pe-4 text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              {isLoadingRuns ? (
                <tr>
                  <td colSpan={7} className="text-center py-5 text-muted">
                    <span
                      className="spinner-border spinner-border-sm me-2"
                      role="status"
                      aria-hidden="true"
                    ></span>
                    Loading run history...
                  </td>
                </tr>
              ) : (
                filteredRuns.map((run) => (
                  <RunRow
                    key={run.id}
                    run={run}
                    runTypeName={getRunTypeName(run.runTypeId)}
                    duration={formatDuration(run.startTime, run.endTime)}
                    isAdmin={isAdmin}
                    canViewOutput={canControlRuns}
                    onDelete={handleDelete}
                    deletingRunId={deletingRunId}
                  />
                ))
              )}
              {!isLoadingRuns && filteredRuns.length === 0 && (
                <tr>
                  <td colSpan={7} className="text-center py-4 text-muted">
                    {runs.length === 0
                      ? pollingError
                        ? 'Run history is unavailable. Retrying...'
                        : runsTotal === 0
                          ? 'No runs recorded.'
                          : 'No runs found on this page.'
                      : 'No runs match the current filters.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>

          {/* Pagination */}
          {runsTotal > runsLimit && (
            <div className="d-flex justify-content-between align-items-center p-3 border-top border-secondary">
              <button
                className="btn btn-sm btn-outline-secondary"
                disabled={isLoadingRuns || runsPage === 1}
                onClick={() => handleRunsPageChange(runsPage - 1)}
              >
                <i className="fa-solid fa-chevron-left me-1"></i> Prev
              </button>
              <span className="text-muted small" aria-live="polite">
                {isLoadingRuns && (
                  <span
                    className="spinner-border spinner-border-sm me-1"
                    role="status"
                    aria-label="Loading page"
                  ></span>
                )}
                Page {runsPage} of {Math.ceil(runsTotal / runsLimit)}
              </span>
              <button
                className="btn btn-sm btn-outline-secondary"
                disabled={
                  isLoadingRuns ||
                  runsPage >= Math.ceil(runsTotal / runsLimit)
                }
                onClick={() => handleRunsPageChange(runsPage + 1)}
              >
                Next <i className="fa-solid fa-chevron-right ms-1"></i>
              </button>
            </div>
          )}
        </div>
      </div>

      {showStopConfirm && activeRun && (
        <div
          className="modal d-block"
          role="dialog"
          aria-modal="true"
          aria-labelledby="stop-run-title"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !isStopping) {
              setShowStopConfirm(false);
            }
          }}
          style={{ backgroundColor: 'rgba(0, 0, 0, 0.7)', zIndex: 1055 }}
        >
          <div className="modal-dialog modal-dialog-centered">
            <div className="modal-content bg-dark border-danger">
              <div className="modal-header border-danger">
                <h5 className="modal-title text-danger" id="stop-run-title">
                  <i className="fa-solid fa-triangle-exclamation me-2"></i>
                  Stop acquisition?
                </h5>
                <button
                  type="button"
                  className="btn-close btn-close-white"
                  aria-label="Close"
                  onClick={() => setShowStopConfirm(false)}
                  disabled={isStopping}
                ></button>
              </div>
              <div className="modal-body">
                <p className="text-light">
                  This will send a stop command to the active acquisition. This
                  action may interrupt data collection.
                </p>
                <dl className="row mb-4 small">
                  <dt className="col-4 text-muted">Run ID</dt>
                  <dd className="col-8 text-light font-monospace">
                    #{activeRun.id}
                  </dd>
                  <dt className="col-4 text-muted">Run type</dt>
                  <dd className="col-8 text-light">
                    {getRunTypeName(activeRun.runTypeId)}
                  </dd>
                  <dt className="col-4 text-muted">Started</dt>
                  <dd className="col-8 text-light">
                    {formatDate(activeRun.startTime)}
                  </dd>
                  <dt className="col-4 text-muted">Elapsed</dt>
                  <dd className="col-8 text-light">
                    {formatDuration(activeRun.startTime, activeRun.endTime)}
                  </dd>
                </dl>

                <div>
                  <label
                    htmlFor="stop-run-confirmation"
                    className="form-label text-warning"
                  >
                    Type the run ID, <strong>{activeRun.id}</strong>, to
                    continue.
                  </label>
                  <input
                    id="stop-run-confirmation"
                    type="text"
                    className="form-control bg-dark text-light border-warning"
                    value={stopConfirmation}
                    onChange={(event) => setStopConfirmation(event.target.value)}
                    autoFocus
                    autoComplete="off"
                    disabled={isStopping}
                  />
                </div>
              </div>
              <div className="modal-footer border-danger">
                <button
                  type="button"
                  className="btn btn-outline-secondary"
                  onClick={() => setShowStopConfirm(false)}
                  disabled={isStopping}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={handleStop}
                  disabled={
                    isStopping ||
                    stopConfirmation.trim() !== String(activeRun.id)
                  }
                >
                  {isStopping ? (
                    <>
                      <span className="spinner-border spinner-border-sm me-2"></span>
                      Stopping...
                    </>
                  ) : (
                    <>
                      <i className="fa-solid fa-stop me-2"></i>Stop Run
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default RunDashboard;
