/**
 * dsh-update-orchestrator core: the guarded maintenance sequence and its report.
 * Pure orchestration: every side effect goes through an injected backend so the
 * flow can be tested without touching a real profile.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const SCHEMA_VERSION = 1;
const STEP_NAMES = ['market', 'plugins', 'dsh', 'restart'];
const MAX_LIST = 200;

export class AlreadyRunningError extends Error {
  constructor(owner) {
    super(`update orchestrator is already running${owner ? ` (started at ${owner.startedAt}, pid ${owner.pid})` : ''}`);
    this.code = 'ALREADY_RUNNING';
  }
}

export class LockLostError extends Error {
  constructor() {
    super('update orchestrator lock was lost to another run');
    this.code = 'LOCK_LOST';
  }
}

export const truncate = (value, max = 600) => {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

export const errorText = (error) => truncate(
  error && typeof error === 'object' && 'message' in error ? error.message : String(error),
  1200,
);

const step = (name) => ({ name, status: 'pending', detail: null });

const emptyReport = (runId, startedAt) => ({
  schemaVersion: SCHEMA_VERSION,
  runId,
  startedAt,
  finishedAt: null,
  status: 'running',
  finalState: 'running',
  steps: {
    market: step('market'),
    plugins: step('plugins'),
    dsh: step('dsh'),
    restart: step('restart'),
  },
  summary: {
    plugins: { total: 0, checked: 0, updatable: 0, updated: 0, upToDate: 0, failed: 0, skipped: 0 },
  },
  updates: [],
  /** Plugins with updates we deliberately do not apply (e.g. dshmarket self-update). */
  manualUpdates: [],
  /** Outcome of the post-run restart prompt; populated by the host layer. */
  restartPrompt: { status: 'not-asked', choice: null, detail: null },
  errors: [],
});

const recordError = (report, { code, message, scope = 'pipeline', target = null }) => {
  report.errors.push({ scope, target, code, message });
};

/** Default periodic check interval (6 hours) and prompt timeout (60 seconds). */
export const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_RESTART_PROMPT_TIMEOUT_MS = 60000;

/**
 * Normalize the interactive restart-prompt outcome onto the report. Pure so it
 * can be unit-tested; it never touches steps/summary/errors (the main report).
 * `result` shapes:
 *   { status: 'asked' }                              — question was shown
 *   { status: 'accepted', choice, detail? }           — user chose immediate restart
 *   { status: 'declined' }                            — user chose later
 *   { status: 'degraded', detail }                    — no agent / subagent / timeout
 */
export function applyRestartPrompt(report, result) {
  if (!report || !result) return report;
  const status = ['asked', 'accepted', 'declined', 'degraded'].includes(result.status) ? result.status : 'degraded';
  report.restartPrompt = {
    status,
    choice: result.choice ?? null,
    detail: truncate(result.detail ?? null, 800),
  };
  return report;
}

/** Extra restart guidance appended to the returned text; never alters the report body. */
export function restartPromptHint(report) {
  const rp = report?.restartPrompt;
  if (!rp || rp.status === 'not-asked') return '';
  if (rp.status === 'degraded') return `\nRestart hint: ${rp.detail ?? 'the restart prompt was unavailable; restart DSH yourself to apply updates'}`;
  if (rp.status === 'accepted' && rp.choice === 'immediate' && rp.detail) return `\nRestart: ${rp.detail}`;
  return '';
}

/**
 * Run one maintenance pass. `backend` supplies all effects.
 *
 * backend contract (each method may be async, none may throw for an expected
 * failure — they return failure values instead):
 *   resolveMarket(): { ready, detail, marketVersion?, bootId? }
 *   listPlugins(): { plugins: [{ name, version, source }] } | { error }
 *   checkUpdates(): { checked, packages: [{ name, source?, installedVersion, latestVersion }], manualUpdates?: [{ name, from, to, reason }] } | { error }
 *   updatePlugin(name, { from, to }): { ok, installedVersion?, detail? } | { ok: false, code?, message }
 *   readInstalledVersion(name): string | null
 *   checkDsh({ previousVersion }): { status, runningVersion, onDiskVersion, detail }
 *   requestRestart({ runId }): { ok, bootId?, detail } | { ok: false, code?, message }
 *   config: { allowRestart: boolean, updateDsh: boolean, lockStaleMs: number, stateDir: string }
 */
export async function runMaintenance({ backend, config, now = Date.now, log = () => {} }) {
  const startedAt = new Date(now()).toISOString();
  const runId = `uo-${startedAt.replace(/[-:.TZ]/g, '')}-${randomUUID().slice(0, 8)}`;
  const report = emptyReport(runId, startedAt);

  const finalize = (status, finalState) => {
    report.status = status;
    report.finalState = finalState;
    report.finishedAt = new Date(now()).toISOString();
    return report;
  };

  // ---- Step 1: market ----------------------------------------------------
  let market;
  try {
    market = await backend.resolveMarket();
  } catch (error) {
    market = { ready: false, detail: errorText(error) };
  }
  if (!market || market.ready !== true) {
    const detail = market?.detail ?? 'plugin market is unavailable';
    report.steps.market = { name: 'market', status: 'failed', detail };
    report.steps.plugins = { ...report.steps.plugins, status: 'cancelled', detail: 'skipped: market unavailable' };
    report.steps.dsh = { ...report.steps.dsh, status: 'cancelled', detail: 'skipped: market unavailable' };
    report.steps.restart = { ...report.steps.restart, status: 'cancelled', detail: 'skipped: market unavailable' };
    recordError(report, { code: 'MARKET_UNAVAILABLE', message: detail });
    log('market unavailable:', detail);
    return finalize('aborted', 'aborted-market');
  }
  report.steps.market = {
    name: 'market',
    status: 'ok',
    detail: market.marketVersion ? `dshmarket ${market.marketVersion}` : 'available',
    marketVersion: market.marketVersion ?? null,
    bootId: market.bootId ?? null,
  };
  log('market ok', market.marketVersion);

  // ---- Step 2: plugins ---------------------------------------------------
  let pluginOutcome = 'ok';
  try {
    pluginOutcome = await runPluginStep({ backend, report, log });
  } catch (error) {
    pluginOutcome = 'failed';
    recordError(report, { code: 'PLUGIN_STEP_FAILED', message: errorText(error), scope: 'plugins' });
  }
  report.steps.plugins = { ...report.steps.plugins, status: pluginOutcome === 'ok' ? 'ok' : pluginOutcome === 'partial' ? 'partial' : 'failed' };

  // ---- Step 3: dsh -------------------------------------------------------
  let dshNeedsRestart = false;
  let dshOutcome = 'ok';
  if (config.updateDsh === false) {
    report.steps.dsh = { ...report.steps.dsh, status: 'skipped', detail: 'dsh update check is disabled in configuration' };
    dshOutcome = 'skipped';
  } else {
    try {
      const previous = market.runningVersion ?? null;
      const dsh = await backend.checkDsh({ previousVersion: previous });
      report.steps.dsh = {
        ...report.steps.dsh,
        status: dsh?.status ?? 'failed',
        detail: dsh?.detail ?? null,
        runningVersion: dsh?.runningVersion ?? null,
        onDiskVersion: dsh?.onDiskVersion ?? null,
      };
      if (dsh?.status === 'needs-restart' || dsh?.status === 'update-pending') {
        dshNeedsRestart = true;
        dshOutcome = 'needs-restart';
      } else if (dsh?.status === 'failed') {
        dshOutcome = 'failed';
        recordError(report, { code: 'DSH_CHECK_FAILED', message: dsh.detail ?? 'DSH update check failed', scope: 'dsh' });
      } else if (dsh?.status === 'skipped') {
        dshOutcome = 'skipped';
      }
    } catch (error) {
      report.steps.dsh = { ...report.steps.dsh, status: 'failed', detail: errorText(error) };
      dshOutcome = 'failed';
      recordError(report, { code: 'DSH_CHECK_FAILED', message: errorText(error), scope: 'dsh' });
    }
  }

  // ---- Step 4: restart ---------------------------------------------------
  const decided = decideRestart({ config, dshNeedsRestart, pluginFailed: report.summary.plugins.failed, pluginOutcome });
  if (decided.kind === 'refused') {
    report.steps.restart = { ...report.steps.restart, status: 'skipped', detail: decided.detail };
    recordError(report, { code: decided.code, message: decided.detail, scope: 'restart' });
    return finalize('completed-with-errors', decided.finalState);
  }
  let trigger;
  try {
    trigger = await backend.requestRestart({ runId });
  } catch (error) {
    trigger = { ok: false, code: 'RESTART_TRIGGER_FAILED', message: errorText(error) };
  }
  if (trigger && trigger.ok === true) {
    report.steps.restart = {
      name: 'restart',
      status: 'triggered',
      detail: trigger.detail ?? 'restart accepted by the host',
      bootId: trigger.bootId ?? null,
      acknowledged: true,
    };
    if (report.summary.plugins.failed > 0 || pluginOutcome !== 'ok' || dshOutcome === 'failed') {
      return finalize('completed-with-errors', 'restart-triggered');
    }
    return finalize('completed', 'restart-triggered');
  }
  const code = trigger?.code ?? 'RESTART_TRIGGER_FAILED';
  const message = trigger?.message ?? 'restart was not accepted by the host';
  report.steps.restart = { name: 'restart', status: 'failed', detail: message, code, acknowledged: false };
  recordError(report, { code, message, scope: 'restart' });
  if (dshNeedsRestart) {
    return finalize('completed-with-errors', 'dsh-updated-restart-failed');
  }
  return finalize('completed-with-errors', 'restart-failed');
}

/** Decide whether the restart step runs, without side effects. */
export function decideRestart({ config, dshNeedsRestart, pluginFailed }) {
  if (pluginFailed > 0) {
    return {
      kind: 'refused',
      code: 'PLUGIN_UPDATES_FAILED',
      detail: `${pluginFailed} plugin update${pluginFailed === 1 ? '' : 's'} failed; restart was not requested`,
      finalState: 'needs-attention',
    };
  }
  if (config.allowRestart !== true) {
    return {
      kind: 'refused',
      code: 'RESTART_NOT_ALLOWED',
      detail: 'restart is disabled: set allowRestart: true for this plugin row after verifying the host is not owned by a desktop shell or supervisor',
      finalState: dshNeedsRestart ? 'needs-restart' : 'up-to-date',
    };
  }
  return { kind: 'trigger' };
}

async function runPluginStep({ backend, report, log }) {
  let listed;
  try {
    listed = await backend.listPlugins();
  } catch (error) {
    recordError(report, { code: 'INSTALLED_LIST_FAILED', message: errorText(error), scope: 'plugins' });
    return 'failed';
  }
  if (!listed || listed.error || !Array.isArray(listed.plugins)) {
    recordError(report, {
      code: 'INSTALLED_LIST_FAILED',
      message: listed?.error ?? 'installed plugin list is unavailable',
      scope: 'plugins',
    });
    return 'failed';
  }
  const installed = listed.plugins.slice(0, MAX_LIST);
  report.summary.plugins.total = installed.length;

  let checked;
  try {
    checked = await backend.checkUpdates();
  } catch (error) {
    recordError(report, { code: 'UPDATE_CHECK_FAILED', message: errorText(error), scope: 'plugins' });
    return 'failed';
  }
  report.summary.plugins.checked = Number.isFinite(checked?.checked) ? checked.checked : 0;
  if (!checked || checked.error || !Array.isArray(checked.packages)) {
    recordError(report, {
      code: 'UPDATE_CHECK_FAILED',
      message: checked?.error ?? 'update check returned no result',
      scope: 'plugins',
    });
    return 'failed';
  }

  // Updates we deliberately do not apply (dshmarket self-update, etc.). Record
  // them in the report so the user gets an explicit manual-update hint.
  if (Array.isArray(checked.manualUpdates)) {
    report.manualUpdates = checked.manualUpdates
      .filter((m) => m && typeof m.name === 'string')
      .map((m) => ({
        name: m.name,
        from: m.from ?? null,
        to: m.to ?? null,
        reason: truncate(m.reason ?? 'manual update required', 400),
      }));
  }

  const autoPackages = checked.packages.filter((p) => p && !report.manualUpdates.some((m) => m.name === p.name));
  const byName = new Map(autoPackages.filter((p) => p && typeof p.name === 'string').map((p) => [p.name, p]));
  const installedNames = new Set(installed.map((p) => p.name));
  for (const extra of autoPackages) {
    if (extra && typeof extra.name === 'string' && !installedNames.has(extra.name)) {
      recordError(report, {
        code: 'NOT_INSTALLED',
        message: 'market reported an update for a package that is not in the installed list; skipped',
        scope: 'plugins',
        target: extra.name,
      });
    }
  }

  for (const plugin of installed) {
    const name = plugin.name;
    const from = plugin.version ?? null;
    const offered = byName.get(name);
    if (!offered) {
      report.summary.plugins.upToDate += 1;
      report.updates.push({ name, from, to: from, action: 'up-to-date' });
      continue;
    }
    report.summary.plugins.updatable += 1;
    const to = offered.latestVersion ?? null;
    const entry = { name, from, to, action: 'pending' };
    report.updates.push(entry);
    try {
      log(`updating ${name}`, from, '->', to);
      const result = await backend.updatePlugin(name, { from, to });
      if (result && result.ok === true) {
        const onDisk = result.installedVersion ?? (await backend.readInstalledVersion(name));
        const expected = to;
        if (expected && String(onDisk) !== String(expected)) {
          entry.action = 'failed';
          entry.installedVersion = onDisk ?? null;
          entry.code = 'VERSION_MISMATCH';
          entry.reason = `market reported success but disk has ${onDisk ?? 'no version'} (expected ${expected})`;
          report.summary.plugins.failed += 1;
          recordError(report, { code: entry.code, message: entry.reason, scope: 'plugin', target: name });
          continue;
        }
        entry.action = 'updated';
        entry.installedVersion = onDisk ?? null;
        report.summary.plugins.updated += 1;
      } else {
        entry.action = 'failed';
        entry.code = result?.code ?? 'UPDATE_FAILED';
        entry.reason = truncate(result?.message ?? 'update failed', 800);
        report.summary.plugins.failed += 1;
        recordError(report, { code: entry.code, message: entry.reason, scope: 'plugin', target: name });
      }
    } catch (error) {
      entry.action = 'failed';
      entry.code = 'UPDATE_FAILED';
      entry.reason = errorText(error);
      report.summary.plugins.failed += 1;
      recordError(report, { code: entry.code, message: entry.reason, scope: 'plugin', target: name });
    }
  }
  report.summary.plugins.skipped = report.summary.plugins.total - report.summary.plugins.updated - report.summary.plugins.failed - report.summary.plugins.upToDate - 0;
  // `skipped` above counts only installed plugins without an entry in the updates list
  // (none today); keep it non-negative.
  if (report.summary.plugins.skipped < 0) report.summary.plugins.skipped = 0;
  return report.summary.plugins.failed > 0 ? 'partial' : 'ok';
}

/** Render the report as compact plain text for a chat reply. */
export function formatReport(report) {
  if (!report) return 'No update orchestrator run has been recorded yet.';
  const icon = { ok: '✅', failed: '❌', partial: '⚠️', skipped: '⏭️', cancelled: '⏭️', triggered: '🚀', pending: '⏳' };
  const line = (s) => `${icon[s.status] ?? '•'} ${s.name}: ${s.status}${s.detail ? ` — ${s.detail}` : ''}`;
  const out = [];
  out.push(`Update run ${report.runId} — ${report.status} (final state: ${report.finalState})`);
  out.push(`Started ${report.startedAt}${report.finishedAt ? `, finished ${report.finishedAt}` : ''}`);
  for (const name of STEP_NAMES) out.push(line(report.steps[name]));
  const changed = report.updates.filter((u) => u.action === 'updated');
  const failed = report.updates.filter((u) => u.action === 'failed');
  const fresh = report.updates.filter((u) => u.action === 'up-to-date');
  out.push('');
  out.push(`Plugins: ${report.summary.plugins.total} installed, ${report.summary.plugins.checked} checked, ${report.summary.plugins.updatable} updatable, ${report.summary.plugins.updated} updated, ${failed.length} failed, ${fresh.length} up to date`);
  if (changed.length) {
    out.push('Updated:');
    for (const u of changed) out.push(`  - ${u.name}: ${u.from ?? '?'} → ${u.installedVersion ?? u.to ?? '?'}`);
  }
  if (failed.length) {
    out.push('Not updated:');
    for (const u of failed) out.push(`  - ${u.name}: ${u.reason} [${u.code}]`);
  }
  if (Array.isArray(report.manualUpdates) && report.manualUpdates.length) {
    out.push('Manual updates (not applied automatically):');
    for (const m of report.manualUpdates) out.push(`  - ${m.name}: ${m.from ?? '?'} → ${m.to ?? '?'} — ${m.reason}`);
  }
  if (report.restartPrompt && report.restartPrompt.status !== 'not-asked') {
    const rp = report.restartPrompt;
    const label = { asked: 'restart prompt shown', accepted: 'restart chosen', declined: 'restart deferred', degraded: 'prompt unavailable' }[rp.status] ?? rp.status;
    out.push(`Restart prompt: ${label}${rp.detail ? ` — ${rp.detail}` : ''}`);
  }
  if (report.errors.length) {
    out.push('Errors:');
    for (const e of report.errors) out.push(`  - [${e.scope ?? 'pipeline'}${e.target ? `:${e.target}` : ''}] ${e.code}: ${e.message}`);
  } else {
    out.push('Errors: none');
  }
  const hint = restartPromptHint(report);
  if (hint) out.push(hint.trim());
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Locking
// ---------------------------------------------------------------------------
const safeId = (value) => String(value).replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * Process-local + on-disk mutual exclusion. Re-entrant only inside the same
 * process; anything else that tries while a lock exists is refused at once.
 */
export function createRunLock({ stateDir, now = Date.now, staleMs = 600_000 }) {
  const lockDir = join(stateDir, 'locks');
  const active = new Map(); // runId -> { startedAt, pid }
  const processToken = randomUUID();

  const lockPath = (runId) => join(lockDir, `${safeId(runId)}.json`);

  async function readLock(file) {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch {
      return null;
    }
  }

  async function acquire(runId) {
    if (active.has(runId)) return { runId, startedAt: active.get(runId).startedAt, pid: process.pid, reentrant: true };
    if (active.size > 0) {
      const [owner] = active.values();
      throw new AlreadyRunningError(owner);
    }
    await mkdir(lockDir, { recursive: true });
    const mine = {
      runId,
      processToken,
      pid: process.pid,
      startedAt: new Date(now()).toISOString(),
      expiresAt: new Date(now() + staleMs).toISOString(),
    };
    try {
      await writeFile(lockPath(runId), JSON.stringify(mine), { flag: 'wx' });
    } catch (error) {
      if (error && error.code === 'EEXIST') {
        let existing = await readLock(lockPath(runId));
        let stale = false;
        if (existing) {
          const expires = Date.parse(existing.expiresAt ?? '');
          if (!Number.isFinite(expires) || expires < now()) {
            stale = true;
          } else if (existing.pid !== process.pid) {
            stale = !isAlive(existing.pid);
          }
        } else {
          // Unreadable/being-written lock: only treat as stale once it is old.
          stale = false;
        }
        if (!stale) throw new AlreadyRunningError(existing ?? { startedAt: 'unknown', pid: 'unknown' });
        await rm(lockPath(runId), { force: true });
        await writeFile(lockPath(runId), JSON.stringify(mine), { flag: 'wx' });
      } else {
        throw error;
      }
    }
    active.set(runId, mine);
    return mine;
  }

  async function release(runId) {
    const mine = active.get(runId);
    if (!mine) return;
    active.delete(runId);
    const current = await readLock(lockPath(runId));
    if (current && current.processToken === processToken && current.runId === runId) {
      await rm(lockPath(runId), { force: true });
    }
  }

  /** True when another run (this process or another) currently holds the lock. */
  async function isBusy() {
    if (active.size > 0) return true;
    const { readdir } = await import('node:fs/promises');
    let entries = [];
    try {
      entries = await readdir(lockDir);
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const current = await readLock(join(lockDir, entry));
      if (!current) continue;
      const expires = Date.parse(current.expiresAt ?? '');
      if (Number.isFinite(expires) && expires >= now()) return true;
      if (current.pid === process.pid) continue;
      if (isAlive(current.pid)) return true;
    }
    return false;
  }

  return { acquire, release, isBusy };
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// Report persistence
// ---------------------------------------------------------------------------
export async function writeReport(stateDir, report) {
  const file = join(stateDir, 'last-report.json');
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  await writeFile(tmp, JSON.stringify(report, null, 2));
  await rename(tmp, file);
  return file;
}

export async function readLastReport(stateDir) {
  try {
    return JSON.parse(await readFile(join(stateDir, 'last-report.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** Stable short hash used to key locks owned by external callers. */
export const hashId = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
