import cron from "node-cron"
import { prisma } from "@flowmind/db"
import { PipelineEngine } from "@flowmind/pipeline-engine"
import { buildLLMProvider, normalizeGraph, publicInferenceError } from "../lib/llm-factory"
import { buildMediaProvider } from "./provider-media"
import { registerActiveRun, unregisterActiveRun } from "./active-runs"
import { openPipelineExecutionContext, type PipelineExecutionContextHandle } from "./pipeline-execution-context"
import { logger } from "../infrastructure";

const log = logger.child({ component: "cron-scheduler" })

function computeNextRun(expression: string): Date | null {
  try {
    const parts = expression.trim().split(/\s+/)
    if (parts.length !== 5) return null

    const now = new Date()
    const next = new Date(now)

    const [minExpr, hourExpr] = parts

    if (minExpr && minExpr !== "*") {
      const min = parseInt(minExpr.replace("*/", ""), 10)
      if (minExpr.startsWith("*/")) {
        const currentMin = now.getMinutes()
        const nextMin = Math.ceil((currentMin + 1) / min) * min
        next.setMinutes(nextMin)
        if (nextMin >= 60) {
          next.setHours(next.getHours() + 1)
          next.setMinutes(nextMin - 60)
        }
      } else {
        next.setMinutes(min)
        if (min <= now.getMinutes()) next.setHours(next.getHours() + 1)
      }
    } else {
      next.setMinutes(now.getMinutes() + 1)
    }

    if (hourExpr && hourExpr !== "*") {
      const hour = parseInt(hourExpr.replace("*/", ""), 10)
      if (hourExpr.startsWith("*/")) {
        const currentHour = now.getHours()
        const nextHour = Math.ceil((currentHour + 1) / hour) * hour
        next.setHours(nextHour % 24)
        if (nextHour >= 24) next.setDate(next.getDate() + 1)
      } else {
        next.setHours(hour)
        if (next <= now) next.setDate(next.getDate() + 1)
      }
    }

    return next > now ? next : null
  } catch {
    return null
  }
}

const scheduledTasks = new Map<string, cron.ScheduledTask>()

export function getCronScheduler() {
  return {
    start,
    stop,
    reschedule,
    getStatus,
  }
}

async function start() {
  const jobs = await prisma.cronJob.findMany({ where: { isActive: true } })
  log.info(`Loading ${jobs.length} active cron jobs`)

  for (const job of jobs) {
    scheduleJob(job.id, job.expression, job.pipelineId)
  }
}

function scheduleJob(jobId: string, expression: string, pipelineId: string) {
  if (scheduledTasks.has(jobId)) {
    scheduledTasks.get(jobId)!.stop()
  }

  if (!cron.validate(expression)) {
    log.warn(`Invalid cron expression for job ${jobId}: ${expression}`)
    return
  }

  const task = cron.schedule(expression, async () => {
    await executeJob(jobId, pipelineId)
  })

  scheduledTasks.set(jobId, task)
  log.info(`Scheduled job ${jobId} with expression: ${expression}`)
}

async function executeJob(jobId: string, pipelineId: string) {
  log.info(`Executing cron job ${jobId} for pipeline ${pipelineId}`)

  let runId: string | null = null
  let runFinished = false
  const controller = new AbortController()
  let executionContext: PipelineExecutionContextHandle | undefined

  try {
    const job = await prisma.cronJob.findUnique({ where: { id: jobId } })
    if (!job || !job.isActive || job.pipelineId !== pipelineId) return
    const pipeline = await prisma.pipeline.findUnique({ where: { id: pipelineId } })
    if (!pipeline) {
      log.error(`Pipeline ${pipelineId} not found for job ${jobId}`)
      return
    }
    if (pipeline.userId !== job.userId) {
      log.error({ jobId }, "Cron job owner does not own the associated pipeline")
      return
    }

    const run = await prisma.pipelineRun.create({
      data: {
        pipelineId,
        status: "RUNNING",
        input: { triggeredBy: "cron", jobId },
        startedAt: new Date(),
      },
    })
    runId = run.id
    registerActiveRun(run.id, controller)

    executionContext = await openPipelineExecutionContext(job.userId, {
      pipeline: { id: pipelineId, userId: job.userId },
      run: { id: run.id, pipelineId },
      session: { ownerId: job.userId, id: `pipeline-run:${run.id}` },
    })
    const engine = new PipelineEngine({
      ownerContext: executionContext.ownerContext,
      pipelineWorkspace: executionContext.workspace,
      llm: buildLLMProvider(job.userId),
      media: buildMediaProvider(job.userId),
    })
    const graph = normalizeGraph(pipeline.graph)

    const result = await engine.execute(run.id, pipelineId, graph, { triggeredBy: "cron", jobId }, undefined, controller.signal)

    const finalStatus = result.status === "success" ? "SUCCESS" : "FAILED"

    await prisma.pipelineRun.update({
      where: { id: run.id },
      data: {
        status: finalStatus as any,
        output: result as any,
        completedAt: new Date(),
      },
    })
    runFinished = true

    await prisma.cronJob.update({
      where: { id: jobId },
      data: {
        lastRunAt: new Date(),
        runCount: { increment: 1 },
        nextRunAt: computeNextRun(job.expression),
      },
    })

    await prisma.pipeline.update({
      where: { id: pipelineId },
      data: {
        runCount: { increment: 1 },
        lastRunAt: new Date(),
        avgDurationMs: result.durationMs,
      },
    })

    log.info({ jobId, status: finalStatus, durationMs: result.durationMs }, "cron job completed")
  } catch (err) {
    const safe = publicInferenceError(err)
    log.error({ err: safe, jobId }, "cron job failed")
    if (runId && !runFinished) {
      await prisma.pipelineRun.update({
        where: { id: runId },
        data: { status: "FAILED", output: { error: safe.message }, completedAt: new Date() },
      }).catch(() => { log.error({ jobId, runId }, "Failed to persist cron run failure") })
    }

    await prisma.cronJob.update({
      where: { id: jobId },
      data: {
        lastRunAt: new Date(),
        runCount: { increment: 1 },
      },
    }).catch(() => {})
  } finally {
    await executionContext?.close()
    if (runId) unregisterActiveRun(runId)
  }
}

function stop() {
  for (const [, task] of scheduledTasks) {
    task.stop()
  }
  scheduledTasks.clear()
  log.info("All cron jobs stopped")
}

function reschedule(jobId: string, expression: string, pipelineId: string) {
  if (scheduledTasks.has(jobId)) {
    scheduledTasks.get(jobId)!.stop()
    scheduledTasks.delete(jobId)
  }
  scheduleJob(jobId, expression, pipelineId)
}

function unschedule(jobId: string) {
  const task = scheduledTasks.get(jobId)
  if (task) {
    task.stop()
    scheduledTasks.delete(jobId)
    log.info(`Unscheduled job ${jobId}`)
  }
}

function getStatus() {
  return {
    activeJobs: scheduledTasks.size,
    jobIds: Array.from(scheduledTasks.keys()),
  }
}

export { unschedule, reschedule }
