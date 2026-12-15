import { db } from './db';
import {
  runs,
  runTypes,
  templates,
  templateRunTypes,
  templateParameters,
  runTypeParameterDefaults,
  runParameterValues,
  runMetadata,
  type Run,
} from './schema';
import { eq, desc, and, count, inArray, lt } from 'drizzle-orm';
import { ENRGDAQClient } from './enrgdaq-client';
import { MessageController } from './messages';
import { WebhookController } from './webhooks';
import {
  DEFAULT_CHANNEL_COUNT,
  applyChannelEnableMask,
  hasChannelEnableMask,
  parseChannelEnableMask,
  type ChannelMaskInfo,
} from './channel-mask';

export interface DetailedRunParameter {
  name: string;
  displayName: string;
  type: string;
  value: string;
}

export interface DetailedRun extends Run {
  runTypeName: string;
  metadata: {
    details: string | null;
    updatedBy: string | null;
    updatedAt: Date | null;
  } | null;
  parameters: DetailedRunParameter[];
}

const RUN_CONTROLLER_RUN_ALIVE_AFTER_MS = 2000;


export class RunController {
  /** Mark stale PENDING runs (older than threshold) as FAILED so they don't stay stuck forever. */
  private static async cleanupStalePendingRuns(): Promise<void> {
    const STALE_PENDING_MS = 60_000; // 1 minute
    const cutoff = new Date(Date.now() - STALE_PENDING_MS);
    try {
      await db
        .update(runs)
        .set({ status: 'FAILED', endTime: new Date() })
        .where(and(eq(runs.status, 'PENDING'), lt(runs.startTime, cutoff)));
    } catch (e) {
      console.warn('[cleanupStalePendingRuns] Failed to cleanup stale PENDING runs:', e);
    }
  }

  static async getAllRuns(
    limit: number = 20,
    offset: number = 0,
  ): Promise<{ runs: Run[]; total: number; activeRun: Run | null }> {
    // Auto-heal any stale PENDING runs that were left behind by a failed start
    await this.cleanupStalePendingRuns();
    // Check liveness of any locally RUNNING run before returning
    const activeRun = await this.getActiveRun(); // This triggers the check

    const [totalResult] = await db
      .select({ count: count() })
      .from(runs)
      .where(eq(runs.isDeleted, false));
    const total = totalResult?.count || 0;

    const data = await db
      .select()
      .from(runs)
      .where(eq(runs.isDeleted, false))
      .orderBy(desc(runs.id))
      .limit(limit)
      .offset(offset);

    const runIds = data.map((r) => r.id);
    let metadataMap = new Map<number, boolean>();

    if (runIds.length > 0) {
      const metadataRecords = await db
        .select({ runId: runMetadata.runId, details: runMetadata.details })
        .from(runMetadata)
        .where(inArray(runMetadata.runId, runIds));

      metadataMap = new Map(
        metadataRecords.map((m) => [
          m.runId,
          !!m.details && m.details.trim() !== '' && m.details !== '<p><br></p>',
        ]),
      );
    }

    const runsWithMetadata = data.map((r) => ({
      ...r,
      hasMetadata: metadataMap.get(r.id) || false,
    }));

    return { runs: runsWithMetadata, total, activeRun };
  }

  static async getAllRunsDetailed(): Promise<DetailedRun[]> {
    const allRuns = await db
      .select()
      .from(runs)
      .where(eq(runs.isDeleted, false))
      .orderBy(desc(runs.id));

    if (allRuns.length === 0) {
      return [];
    }

    const runIds = allRuns.map((r) => r.id);

    // Fetch all run types
    const allRunTypes = await db.select().from(runTypes);
    const runTypeMap = new Map(allRunTypes.map((rt) => [rt.id, rt.name]));

    // Fetch all metadata for these runs
    const metadataRecords = await db
      .select({
        runId: runMetadata.runId,
        details: runMetadata.details,
        updatedBy: runMetadata.updatedBy,
        updatedAt: runMetadata.updatedAt,
      })
      .from(runMetadata)
      .where(inArray(runMetadata.runId, runIds));

    const metadataMap = new Map(
      metadataRecords.map((m) => [
        m.runId,
        {
          details: m.details,
          updatedBy: m.updatedBy,
          updatedAt: m.updatedAt,
        },
      ]),
    );

    // Fetch all parameters for these runs
    const paramRecords = await db
      .select({
        runId: runParameterValues.runId,
        name: templateParameters.name,
        displayName: templateParameters.displayName,
        type: templateParameters.type,
        value: runParameterValues.value,
      })
      .from(runParameterValues)
      .innerJoin(
        templateParameters,
        eq(runParameterValues.parameterId, templateParameters.id),
      )
      .where(inArray(runParameterValues.runId, runIds));

    const paramsByRunId = new Map<number, DetailedRunParameter[]>();
    for (const p of paramRecords) {
      const list = paramsByRunId.get(p.runId) || [];
      list.push({
        name: p.name,
        displayName: p.displayName,
        type: p.type,
        value: p.value,
      });
      paramsByRunId.set(p.runId, list);
    }

    return allRuns.map((r) => ({
      ...r,
      runTypeName: (r.runTypeId ? runTypeMap.get(r.runTypeId) : undefined) || 'Generic',
      metadata: metadataMap.get(r.id) || null,
      parameters: paramsByRunId.get(r.id) || [],
    }));
  }

  static async getActiveRun(): Promise<Run | null> {

    const result = await db
      .select()
      .from(runs)
      .where(eq(runs.status, 'RUNNING'))
      .limit(1);
    const run = result[0] || null;

    if (run) {
      // Check if scheduled end time has passed
      if (run.scheduledEndTime && new Date() >= run.scheduledEndTime) {
        console.log(
          `Run ${run.id} reached scheduled end time. Automatically stopping.`,
        );
        if (run.clientId) {
          try {
            await this.stopRun(run.id, run.clientId);
          } catch (e) {
            console.error(`Failed to auto-stop run ${run.id}:`, e);
          }
        } else {
          // No clientId, just mark as completed
          await db
            .update(runs)
            .set({ status: 'COMPLETED', endTime: new Date() })
            .where(eq(runs.id, run.id));
        }
        return null; // No longer active
      }

      // Verify liveness
      try {
        // If we don't know the client ID, we can't check.
        if (!run.clientId) return run;

        const status = await ENRGDAQClient.getStatus(run.clientId);
        const activeJobIds =
          status?.daq_jobs.map((job: any) => job.unique_id) || [];

        let expectedJobIds: string[] = [];
        if (run.daqJobIds) {
          if (Array.isArray(run.daqJobIds)) {
            expectedJobIds = run.daqJobIds as string[];
          } else if (typeof run.daqJobIds === 'string') {
            try {
              expectedJobIds = JSON.parse(run.daqJobIds) as string[];
            } catch (e) {
              console.error('Failed to parse expectedJobIds:', e);
            }
          }
        }

        // Check if ALL expected jobs are active
        const allActive =
          expectedJobIds.length > 0 &&
          expectedJobIds.every((id) => activeJobIds.includes(id));
        if (
          !allActive &&
          expectedJobIds.length > 0 &&
          new Date().getTime() - run.startTime.getTime() >
            RUN_CONTROLLER_RUN_ALIVE_AFTER_MS
        ) {
          // Run is effectively done (or crashed)
          console.log(
            `Run ${run.id} jobs are no longer active. Marking as COMPLETED. ${expectedJobIds} vs ${activeJobIds}`,
          );
          await db
            .update(runs)
            .set({ status: 'COMPLETED', endTime: new Date() })
            .where(eq(runs.id, run.id));
          return null; // No longer active
        }
      } catch (e) {
        console.warn(`Failed to verify run ${run.id} liveness:`, e);
      }
    }

    return run;
  }

  /**
   * Check ALL running runs and stop any that have passed their
   * scheduled end time or whose DAQ jobs are no longer alive.
   * Called by the server-side background job (instrumentation.ts)
   * and also by the existing getActiveRun flow via getAllRuns.
   */
  static async checkAndStopExpiredRuns(): Promise<void> {
    await this.cleanupStalePendingRuns();
    const runningRuns = await db
      .select()
      .from(runs)
      .where(eq(runs.status, 'RUNNING'));

    for (const run of runningRuns) {
      try {
        let shouldStop = false;
        let stopReason = '';

        // Check scheduled end time
        if (
          run.scheduledEndTime &&
          new Date() >= run.scheduledEndTime
        ) {
          shouldStop = true;
          stopReason = 'scheduled end time reached';
        }

        // Check liveness
        if (!shouldStop && run.clientId) {
          try {
            const status = await ENRGDAQClient.getStatus(run.clientId);
            const activeJobIds =
              status?.daq_jobs.map((job: any) => job.unique_id) || [];

            let expectedJobIds: string[] = [];
            if (run.daqJobIds) {
              if (Array.isArray(run.daqJobIds)) {
                expectedJobIds = run.daqJobIds as string[];
              } else if (typeof run.daqJobIds === 'string') {
                try {
                  expectedJobIds = JSON.parse(run.daqJobIds) as string[];
                } catch (e) {
                  console.error('Failed to parse expectedJobIds:', e);
                }
              }
            }

            const allActive =
              expectedJobIds.length > 0 &&
              expectedJobIds.every((id) => activeJobIds.includes(id));
            if (
              !allActive &&
              expectedJobIds.length > 0 &&
              new Date().getTime() - run.startTime.getTime() >
                RUN_CONTROLLER_RUN_ALIVE_AFTER_MS
            ) {
              shouldStop = true;
              stopReason = `jobs no longer active (expected: ${expectedJobIds.join(', ')}, active: ${activeJobIds.join(', ')})`;
            }
          } catch (e) {
            // Can't reach client, skip liveness check for this run
            console.warn(
              `[checkAndStopExpiredRuns] Failed to verify run ${run.id} liveness:`,
              e,
            );
          }
        }

        if (shouldStop) {
          console.log(
            `[checkAndStopExpiredRuns] Auto-stopping run ${run.id}: ${stopReason}`,
          );
          if (run.clientId) {
            try {
              await this.stopRun(run.id, run.clientId);
            } catch (e) {
              console.error(
                `[checkAndStopExpiredRuns] Failed to stop run ${run.id}, marking as COMPLETED anyway:`,
                e,
              );
              // Mark as COMPLETED directly if stopRun fails
              await db
                .update(runs)
                .set({ status: 'COMPLETED', endTime: new Date() })
                .where(eq(runs.id, run.id));
            }
          } else {
            // No clientId, just mark as completed
            await db
              .update(runs)
              .set({ status: 'COMPLETED', endTime: new Date() })
              .where(eq(runs.id, run.id));
          }
        }
      } catch (e) {
        console.error(
          `[checkAndStopExpiredRuns] Unexpected error for run ${run.id}:`,
          e,
        );
      }
    }
  }

  static async startRun(
    description: string,
    clientId: string,
    runTypeId: number,
    parameterValues?: Record<string, string>,
    scheduledEndTime?: Date,
    userId?: number | null,
    channelEnableMask?: number,
  ): Promise<Run> {
    console.log('[startRun] Starting run process...');

    if (runTypeId !== undefined && runTypeId !== null) {
      const [runType] = await db
        .select({ disabled: runTypes.disabled })
        .from(runTypes)
        .where(eq(runTypes.id, runTypeId))
        .limit(1);

      if (!runType) {
        throw new Error('Run type not found');
      }
      if (runType.disabled) {
        throw new Error('Run type is disabled');
      }
    }

    // 1. Check for existing active run
    await this.ensureNoActiveRun();

    // 2. Create the run entry FIRST with PENDING status to get the real ID
    console.log('[startRun] Creating run entry to obtain run ID...');
    const [run] = await db
      .insert(runs)
      .values({
        description,
        status: 'PENDING',
        clientId,
        runTypeId: runTypeId || null,
        scheduledEndTime: scheduledEndTime || null,
      })
      .returning();
    console.log(`[startRun] Created run with ID: ${run.id}`);

    try {
      if (userId) {
        await db.insert(runMetadata).values({
          runId: run.id,
          userId: userId,
        });
      }

      // 3. Generate configs with real run ID
      console.log('[startRun] Generating configs from templates...');
      const runConfigs = await this.generateRunConfigs(
        run.id,
        runTypeId,
        parameterValues,
        channelEnableMask,
      );
      console.log(`[startRun] Generated ${runConfigs.length} configs.`);

      if (runConfigs.length === 0) {
        throw new Error(
          `No templates with type="run" found for RunType: ${runTypeId}`,
        );
      }

      // 4. Start jobs with real run ID in config
      const runToken = crypto.randomUUID().split('-')[0];
      const { jobNames, fullConfigs } = await this.startDAQJobs(
        clientId,
        runConfigs,
        runToken,
      );

      // 5. Verify all jobs are running
      await this.verifyDAQJobs(clientId, jobNames);

      // 6. Store parameter values
      await this.storeRunParameterValues(run.id, runTypeId, parameterValues);

      // 7. Update run to RUNNING with config and job IDs
      const combinedConfig = fullConfigs.join('\n\n# -- NEXT JOB --\n\n');
      await db
        .update(runs)
        .set({
          status: 'RUNNING',
          config: combinedConfig,
          daqJobIds: jobNames,
        })
        .where(eq(runs.id, run.id));

      // 8. Send associated message templates (non-blocking)
      this.sendRunMessages(
        run.id,
        clientId,
        runTypeId,
        parameterValues || {},
      ).catch((e) => console.error('Failed to send run messages:', e));

      // 9. Dispatch Webhook
      WebhookController.dispatchRunEvent('run_started', {
        id: run.id,
        description,
        clientId,
        runTypeId,
        parameterValues: parameterValues || {},
      }).catch((e: any) => console.error('Failed to dispatch run webhook:', e));

      return {
        ...run,
        status: 'RUNNING',
        config: combinedConfig,
        daqJobIds: jobNames,
      };
    } catch (e) {
      // Mark the PENDING run as FAILED instead of leaving it stuck at PENDING.
      // Previously we tried to DELETE the row, but that fails with FK violation
      // when run_metadata was already inserted, leaving PENDING forever.
      console.error('[startRun] Failed, marking run as FAILED:', e);
      try {
        await db
          .update(runs)
          .set({ status: 'FAILED', endTime: new Date() })
          .where(eq(runs.id, run.id));
      } catch (updateErr) {
        console.error('[startRun] Failed to mark run as FAILED:', updateErr);
        // Fallback: try to hard-delete including dependent rows
        try {
          await db.delete(runMetadata).where(eq(runMetadata.runId, run.id));
          await db
            .delete(runParameterValues)
            .where(eq(runParameterValues.runId, run.id));
          await db.delete(runs).where(eq(runs.id, run.id));
        } catch (deleteErr) {
          console.error('[startRun] Failed to cleanup PENDING run entry:', deleteErr);
        }
      }
      throw e;
    }
  }

  /**
   * Ensures no run is currently active. Throws if one exists.
   * Also considers recent PENDING runs as active to avoid concurrent starts,
   * but first heals any stale PENDING left from previous failures.
   */
  private static async ensureNoActiveRun(): Promise<void> {
    console.log('[startRun] Checking for existing active run...');
    await this.cleanupStalePendingRuns();
    const existing = await this.getActiveRun();
    if (existing) {
      throw new Error('A run is already in progress');
    }
    const pending = await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.status, 'PENDING'))
      .limit(1);
    if (pending.length > 0) {
      throw new Error('A run is already being started (PENDING)');
    }
    console.log('[startRun] No active run found.');
  }

  /**
   * Prepares a job config by prepending the unique job ID.
   */
  private static prepareJobConfig(
    templateName: string,
    config: string,
    runToken: string,
  ): { uniqueJobName: string; fullConfig: string } {
    const uniqueJobName = `${templateName}_${runToken}_${
      crypto.randomUUID().split('-')[0]
    }`;
    const fullConfig = `daq_job_unique_id = "${uniqueJobName}"\n` + config;
    return { uniqueJobName, fullConfig };
  }

  /**
   * Starts DAQ jobs on the client. Returns job names and full configs.
   * Cleans up started jobs if any job fails to start.
   */
  private static async startDAQJobs(
    clientId: string,
    runConfigs: Array<{
      name: string;
      config: string;
      restartOnCrash: boolean;
    }>,
    runToken: string,
  ): Promise<{ jobNames: string[]; fullConfigs: string[] }> {
    const jobNames: string[] = [];
    const fullConfigs: string[] = [];

    console.log(
      `[startRun] Starting ${runConfigs.length} jobs with token ${runToken}...`,
    );

    try {
      for (const rc of runConfigs) {
        const { uniqueJobName, fullConfig } = this.prepareJobConfig(
          rc.name,
          rc.config,
          runToken,
        );

        console.log(
          `[startRun] Starting job: ${uniqueJobName} (restartOnCrash: ${rc.restartOnCrash})`,
        );
        await ENRGDAQClient.runJob(clientId, fullConfig, rc.restartOnCrash);
        console.log(`[startRun] Job started: ${uniqueJobName}`);

        jobNames.push(uniqueJobName);
        fullConfigs.push(fullConfig);
      }
    } catch (e) {
      console.error('[startRun] Failed to start one or more jobs:', e);
      if (jobNames.length > 0) {
        await this.cleanupJobs(clientId, jobNames);
      }
      throw new Error(
        `Failed to start DAQ jobs: ${
          e instanceof Error ? e.message : 'Unknown error'
        }`,
      );
    }

    console.log(`[startRun] All ${jobNames.length} jobs started.`);
    return { jobNames, fullConfigs };
  }

  /**
   * Verifies that all expected jobs are running on the client.
   * Retries verification with delays. Cleans up and throws on failure.
   */
  private static async verifyDAQJobs(
    clientId: string,
    jobNames: string[],
  ): Promise<void> {
    const VERIFICATION_DELAY_MS = 2000;
    const VERIFICATION_RETRIES = 3;
    const RETRY_DELAY_MS = 1000;

    console.log(
      `[startRun] Waiting ${VERIFICATION_DELAY_MS}ms before verification...`,
    );
    await new Promise((resolve) => setTimeout(resolve, VERIFICATION_DELAY_MS));

    let failedJobs: string[] = [];

    for (let attempt = 0; attempt < VERIFICATION_RETRIES; attempt++) {
      try {
        const status = await ENRGDAQClient.getStatus(clientId);
        const activeJobs = status?.daq_jobs || [];

        failedJobs = this.findFailedJobs(jobNames, activeJobs);

        if (failedJobs.length === 0) {
          console.log('[startRun] All jobs verified successfully.');
          return;
        }

        console.warn(
          `Job verification attempt ${attempt + 1}/${VERIFICATION_RETRIES}: ` +
            `${failedJobs.length} jobs not yet active`,
        );

        if (attempt < VERIFICATION_RETRIES - 1) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        }
      } catch (e) {
        console.error(
          `Failed to verify job status (attempt ${attempt + 1}):`,
          e,
        );
        if (attempt < VERIFICATION_RETRIES - 1) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        }
      }
    }

    // Verification failed after all retries
    console.error(
      `Job verification failed. Failed jobs: ${failedJobs.join(', ')}`,
    );
    await this.cleanupJobs(clientId, jobNames);
    throw new Error(
      `DAQ jobs failed to start properly. Failed jobs: ${failedJobs.join(
        ', ',
      )}. ` +
        `Jobs have been terminated. Please check your configuration and try again.`,
    );
  }

  /**
   * Finds jobs that are not present or not alive in the active jobs list.
   */
  private static findFailedJobs(
    expectedJobIds: string[],
    activeJobs: Array<{ unique_id: string; is_alive?: boolean }>,
  ): string[] {
    const failedJobs: string[] = [];
    for (const expectedJobId of expectedJobIds) {
      const activeJob = activeJobs.find(
        (job) => job.unique_id === expectedJobId,
      );
      if (!activeJob || activeJob.is_alive === false) {
        failedJobs.push(expectedJobId);
      }
    }
    return failedJobs;
  }

  /**
   * Stores parameter values for a run.
   */
  private static async storeRunParameterValues(
    runId: number,
    runTypeId: number,
    parameterValues?: Record<string, string>,
  ): Promise<void> {
    if (!parameterValues || Object.keys(parameterValues).length === 0) {
      return;
    }

    const paramDefs = await db
      .select({
        id: templateParameters.id,
        name: templateParameters.name,
        displayName: templateParameters.displayName,
        required: templateParameters.required,
        defaultValue: templateParameters.defaultValue,
      })
      .from(templateParameters)
      .innerJoin(
        templateRunTypes,
        eq(templateParameters.templateId, templateRunTypes.templateId),
      )
      .where(eq(templateRunTypes.runTypeId, runTypeId));

    // Deduplicate by parameter name
    const uniqueParams = new Map<string, (typeof paramDefs)[0]>();
    for (const param of paramDefs) {
      if (!uniqueParams.has(param.name)) {
        uniqueParams.set(param.name, param);
      }
    }

    const paramInserts = [];
    for (const paramDef of Array.from(uniqueParams.values())) {
      const value = parameterValues[paramDef.name];
      if (value !== undefined) {
        paramInserts.push({
          runId,
          parameterId: paramDef.id,
          value: value,
        });
      } else if (paramDef.defaultValue) {
        paramInserts.push({
          runId,
          parameterId: paramDef.id,
          value: paramDef.defaultValue,
        });
      }
    }

    if (paramInserts.length > 0) {
      await db.insert(runParameterValues).values(paramInserts);
    }
  }

  /**
   * Helper to clean up started jobs when startup fails
   */
  private static async cleanupJobs(
    clientId: string,
    jobNames: string[],
  ): Promise<void> {
    console.log(`Cleaning up ${jobNames.length} jobs after startup failure...`);
    try {
      await Promise.all(
        jobNames.map((name) =>
          ENRGDAQClient.stopJob(clientId, name, true).catch((e) =>
            console.error(`Failed to cleanup job ${name}:`, e),
          ),
        ),
      );
    } catch (cleanupErr) {
      console.error('Failed to cleanup started jobs:', cleanupErr);
    }
  }

  static async stopRun(runId: number, clientId: string): Promise<void> {
    const [run] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);

    if (!run || run.status !== 'RUNNING') return;

    // Stop Job(s)
    let jobNames: string[] = [];

    // Use JSON column if available
    if (run.daqJobIds) {
      if (Array.isArray(run.daqJobIds)) {
        jobNames = run.daqJobIds as string[];
      } else if (typeof run.daqJobIds === 'string') {
        try {
          jobNames = JSON.parse(run.daqJobIds) as string[];
        } catch (e) {
          console.error('Failed to parse daqJobIds in stopRun:', e);
        }
      }
    }

    if (jobNames.length > 0) {
      try {
        await Promise.all(
          jobNames.map((name) =>
            ENRGDAQClient.stopJob(clientId, name, true).catch((e) =>
              console.error(`Failed to stop job ${name}`, e),
            ),
          ),
        );
      } catch (e) {
        console.error('Failed to stop jobs', e);
      }
    }

    // Update DB
    await db
      .update(runs)
      .set({ status: 'COMPLETED', endTime: new Date() })
      .where(eq(runs.id, runId));

    // Dispatch webhook
    WebhookController.dispatchRunEvent('run_stopped', {
      id: runId,
      description: run.description,
      clientId,
      runTypeId: run.runTypeId,
      jobNames,
    }).catch((e: any) => console.error('Failed to dispatch run webhook:', e));
  }

  static async deleteRun(runId: number): Promise<void> {
    const [run] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);

    if (!run) throw new Error('Run not found');
    if (run.status === 'RUNNING') {
      throw new Error('Cannot delete a running run. Stop it first.');
    }

    await db.update(runs).set({ isDeleted: true }).where(eq(runs.id, runId));
  }

  /**
   * Channel selection info for a run type: whether any of its run templates
   * sets `channel_enable_mask`, and the template's literal mask if it has one.
   */
  static async getChannelMaskInfo(runTypeId: number): Promise<ChannelMaskInfo> {
    const configs = (await this.getRunTemplates(runTypeId))
      .map((t) => t.config)
      .filter(hasChannelEnableMask);
    const mask =
      configs.map(parseChannelEnableMask).find((m) => m !== null) ?? null;
    return {
      supported: configs.length > 0,
      mask,
      channelCount: Math.max(
        DEFAULT_CHANNEL_COUNT,
        mask ? mask.toString(2).length : 0,
      ),
    };
  }

  private static getRunTemplates(runTypeId: number) {
    return db
      .select({
        name: templates.name,
        config: templates.config,
        restartOnCrash: templates.restartOnCrash,
      })
      .from(templates)
      .innerJoin(
        templateRunTypes,
        eq(templates.id, templateRunTypes.templateId),
      )
      .where(
        and(
          eq(templateRunTypes.runTypeId, runTypeId),
          eq(templates.type, 'run'),
        ),
      );
  }

  private static async generateRunConfigs(
    runId: number,
    runTypeId: number,
    parameterValues?: Record<string, string>,
    channelEnableMask?: number,
  ): Promise<Array<{ name: string; config: string; restartOnCrash: boolean }>> {
    const rows = await this.getRunTemplates(runTypeId);

    return rows.map((t) => {
      // Replace {RUN_ID} with actual run ID
      let config = t.config.replace(/\{RUN_ID\}/g, runId.toString());

      // Replace parameter placeholders like {MV_THRESHOLD}
      if (parameterValues) {
        for (const [paramName, value] of Object.entries(parameterValues)) {
          const placeholder = new RegExp(
            `\\{${paramName.toUpperCase()}\\}`,
            'g',
          );
          config = config.replace(placeholder, value);
        }
      }

      // Channels picked on the dashboard override the template's mask
      if (channelEnableMask !== undefined) {
        config = applyChannelEnableMask(config, channelEnableMask);
      }

      return {
        name: t.name,
        config,
        restartOnCrash: t.restartOnCrash,
      };
    });
  }

  static async getRunParameterValues(
    runId: number,
  ): Promise<Array<{ name: string; displayName: string; value: string }>> {
    const values = await db
      .select({
        name: templateParameters.name,
        displayName: templateParameters.displayName,
        value: runParameterValues.value,
      })
      .from(runParameterValues)
      .innerJoin(
        templateParameters,
        eq(runParameterValues.parameterId, templateParameters.id),
      )
      .where(eq(runParameterValues.runId, runId));

    return values;
  }

  /**
   * Send all message templates associated with a run type.
   * Delegates to MessageController for actual sending.
   */
  private static async sendRunMessages(
    runId: number,
    clientId: string,
    runTypeId: number,
    parameterValues: Record<string, string>,
  ): Promise<void> {
    await MessageController.sendMessagesForRunType(
      runTypeId,
      runId,
      clientId,
      parameterValues,
    );
  }
}
