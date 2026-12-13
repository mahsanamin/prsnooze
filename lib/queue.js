const { EventEmitter } = require("node:events");

/**
 * In-memory FIFO queue with a configurable number of async workers.
 *
 * runner: async (job, helpers) => void
 *   helpers.emit(event)  — broadcast an event for this job
 *   helpers.signal       — AbortSignal that fires if the job is cancelled
 *
 * concurrency: how many jobs may run at once (default 1). The queue never
 * runs more than this many runners concurrently; extra jobs wait in `pending`.
 *
 * Events on the queue's EventEmitter:
 *   "job"   -> { jobId, event }     for every emitted event from runner / queue
 *   "state" -> { jobId, state }     coarse state changes (queued/running/done/failed)
 */
class Queue extends EventEmitter {
  constructor(runner, { concurrency = 1 } = {}) {
    super();
    this.runner = runner;
    this.concurrency = Math.max(1, concurrency | 0);
    this.pending = [];
    this.active = new Map(); // jobId -> job (currently running)
  }

  enqueue(job) {
    // One job is one run at a time: a second entry would run the same review
    // twice in the same worktree.
    if (this.active.has(job.id) || this.pending.some((j) => j.id === job.id)) return job;
    this.pending.push(job);
    this.emit("state", { jobId: job.id, state: "queued", position: this.pending.length });
    this.emit("job", {
      jobId: job.id,
      event: { kind: "queued", position: this.pending.length, ts: Date.now() },
    });
    setImmediate(() => this._drain());
    return job;
  }

  setConcurrency(value) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 1) throw new Error("concurrency must be at least 1");
    this.concurrency = parsed;
    setImmediate(() => this._drain());
    return this.concurrency;
  }

  // Fill open worker slots with pending jobs.
  _drain() {
    while (this.active.size < this.concurrency && this.pending.length > 0) {
      const job = this.pending.shift();
      // Fire and forget — _runJob manages its own lifecycle and re-drains.
      this._runJob(job);
    }
  }

  async _runJob(job) {
    this.active.set(job.id, job);

    const ac = new AbortController();
    job.abort = ac;
    const helpers = {
      emit: (event) => this.emit("job", { jobId: job.id, event: { ts: Date.now(), ...event } }),
      signal: ac.signal,
    };

    this.emit("state", { jobId: job.id, state: "running" });
    helpers.emit({ kind: "started" });

    try {
      await this.runner(job, helpers);
      this.emit("state", { jobId: job.id, state: "done" });
      helpers.emit({ kind: "done" });
    } catch (e) {
      if (e && e.skip) {
        // A runner can bail for a reason that is not a fault: the PR merged
        // while the job sat in the queue, say. End the job the same way a
        // runner that emits "skipped" and returns does, state "done", so the
        // UI shows a skip rather than a red failure the user has to look at.
        helpers.emit({
          kind: "skipped",
          reason: e.skipReason || e.code || "skipped",
          message: e.skipMessage || e.message,
          detail: e.skipDetail || "",
        });
        this.emit("state", { jobId: job.id, state: "done" });
        helpers.emit({ kind: "done" });
      } else {
        this.emit("state", { jobId: job.id, state: "failed" });
        helpers.emit({ kind: "failed", error: e.message, code: e.code });
      }
    } finally {
      this.active.delete(job.id);
      setImmediate(() => this._drain());
    }
  }

  status() {
    const runningJobIds = Array.from(this.active.keys());
    return {
      runningJobIds,
      // Back-compat for the current single-view UI (updated in the tabbed pass).
      runningJobId: runningJobIds[0] || null,
      running: runningJobIds.length,
      concurrency: this.concurrency,
      pending: this.pending.map((j) => j.id),
    };
  }
}

module.exports = { Queue };
