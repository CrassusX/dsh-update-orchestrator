import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runMaintenance,
  decideRestart,
  createRunLock,
  AlreadyRunningError,
  formatReport,
  writeReport,
  readLastReport,
  applyRestartPrompt,
  restartPromptHint,
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_RESTART_PROMPT_TIMEOUT_MS,
} from '../lib/core.js';

const baseConfig = { allowRestart: true, updateDsh: true, lockStaleMs: 600000 };

function okMarket() {
  return { ready: true, detail: 'ok', marketVersion: '1.88.2' };
}

function happyBackend(overrides = {}) {
  return {
    config: baseConfig,
    resolveMarket: async () => okMarket(),
    listPlugins: async () => ({ plugins: [
      { name: 'plug-a', version: '1.0.0' },
      { name: 'plug-b', version: '2.0.0' },
    ] }),
    checkUpdates: async () => ({ checked: 2, packages: [
      { name: 'plug-a', installedVersion: '1.0.0', latestVersion: '1.1.0' },
    ] }),
    updatePlugin: async () => ({ ok: true, installedVersion: '1.1.0' }),
    readInstalledVersion: async () => '1.1.0',
    checkDsh: async () => ({ status: 'up-to-date', detail: 'current', runningVersion: '0.3.0-rc.3', onDiskVersion: '0.3.0-rc.3' }),
    requestRestart: async () => ({ ok: true, bootId: 'boot-1', detail: 'accepted' }),
    ...overrides,
  };
}

test('market unavailable aborts everything with a clear state', async () => {
  const backend = happyBackend({ resolveMarket: async () => ({ ready: false, detail: 'not installed' }) });
  const report = await runMaintenance({ backend, config: baseConfig });
  assert.equal(report.finalState, 'aborted-market');
  assert.equal(report.status, 'aborted');
  assert.equal(report.steps.market.status, 'failed');
  assert.equal(report.steps.plugins.status, 'cancelled');
  assert.equal(report.steps.dsh.status, 'cancelled');
  assert.equal(report.steps.restart.status, 'cancelled');
  assert.ok(report.errors.some((e) => e.code === 'MARKET_UNAVAILABLE'));
  assert.equal(report.updates.length, 0);
});

test('happy path updates one plugin, verifies disk, triggers restart', async () => {
  const report = await runMaintenance({ backend: happyBackend(), config: baseConfig });
  assert.equal(report.finalState, 'restart-triggered');
  assert.equal(report.status, 'completed');
  assert.equal(report.steps.market.status, 'ok');
  assert.equal(report.steps.plugins.status, 'ok');
  assert.equal(report.steps.dsh.status, 'up-to-date');
  assert.equal(report.steps.restart.status, 'triggered');
  assert.equal(report.summary.plugins.total, 2);
  assert.equal(report.summary.plugins.updatable, 1);
  assert.equal(report.summary.plugins.updated, 1);
  assert.equal(report.summary.plugins.upToDate, 1);
  const updated = report.updates.find((u) => u.action === 'updated');
  assert.equal(updated.name, 'plug-a');
  assert.equal(updated.installedVersion, '1.1.0');
  assert.equal(report.errors.length, 0);
});

test('plugin failure is recorded and restart is refused', async () => {
  const backend = happyBackend({
    updatePlugin: async () => ({ ok: false, code: 'UPDATE_FAILED', message: 'network timeout' }),
    requestRestart: async () => { throw new Error('should not be called'); },
  });
  const report = await runMaintenance({ backend, config: baseConfig });
  assert.equal(report.finalState, 'needs-attention');
  assert.equal(report.summary.plugins.failed, 1);
  assert.equal(report.steps.restart.status, 'skipped');
  const failed = report.updates.find((u) => u.name === 'plug-a');
  assert.equal(failed.action, 'failed');
  assert.equal(failed.reason, 'network timeout');
  assert.ok(report.errors.some((e) => e.code === 'PLUGIN_UPDATES_FAILED'));
});

test('version mismatch after reported success is caught', async () => {
  const backend = happyBackend({
    updatePlugin: async () => ({ ok: true, installedVersion: '0.9.0' }),
    requestRestart: async () => { throw new Error('should not be called'); },
  });
  const report = await runMaintenance({ backend, config: baseConfig });
  const failed = report.updates.find((u) => u.name === 'plug-a');
  assert.equal(failed.action, 'failed');
  assert.equal(failed.code, 'VERSION_MISMATCH');
  assert.equal(report.summary.plugins.updated, 0);
});

test('plugins are updated serially, never concurrently', async () => {
  let active = 0;
  let peak = 0;
  const backend = happyBackend({
    listPlugins: async () => ({ plugins: [
      { name: 'a', version: '1.0.0' },
      { name: 'b', version: '1.0.0' },
      { name: 'c', version: '1.0.0' },
    ] }),
    checkUpdates: async () => ({ checked: 3, packages: [
      { name: 'a', latestVersion: '1.0.1' },
      { name: 'b', latestVersion: '1.0.1' },
      { name: 'c', latestVersion: '1.0.1' },
    ] }),
    updatePlugin: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return { ok: true, installedVersion: '1.0.1' };
    },
  });
  await runMaintenance({ backend, config: baseConfig });
  assert.equal(peak, 1, 'updates must never overlap');
});

test('update error for one plugin does not stop the others', async () => {
  const backend = happyBackend({
    listPlugins: async () => ({ plugins: [
      { name: 'a', version: '1.0.0' },
      { name: 'b', version: '1.0.0' },
    ] }),
    checkUpdates: async () => ({ checked: 2, packages: [
      { name: 'a', latestVersion: '1.0.1' },
      { name: 'b', latestVersion: '1.0.1' },
    ] }),
    updatePlugin: async (name) => name === 'a'
      ? { ok: false, code: 'X', message: 'boom' }
      : { ok: true, installedVersion: '1.0.1' },
  });
  const report = await runMaintenance({ backend, config: baseConfig });
  assert.equal(report.summary.plugins.failed, 1);
  assert.equal(report.summary.plugins.updated, 1);
});

test('dsh pending needs restart; config can disable dsh check', async () => {
  const pending = happyBackend({ checkDsh: async () => ({ status: 'update-pending', detail: 'new dsh available', runningVersion: '0.3.0', onDiskVersion: '0.3.0', targetVersion: '0.3.1' }) });
  const r1 = await runMaintenance({ backend: pending, config: baseConfig });
  assert.equal(r1.finalState, 'restart-triggered');
  assert.equal(r1.steps.dsh.status, 'update-pending');

  const r2 = await runMaintenance({ backend: pending, config: { ...baseConfig, updateDsh: false } });
  assert.equal(r2.steps.dsh.status, 'skipped');
});

test('restart failure is reported honestly', async () => {
  const backend = happyBackend({ requestRestart: async () => ({ ok: false, code: 'RESTART_HTTP_403', message: 'forbidden' }) });
  const report = await runMaintenance({ backend, config: baseConfig });
  assert.equal(report.finalState, 'restart-failed');
  assert.equal(report.steps.restart.status, 'failed');
  assert.ok(report.errors.some((e) => e.code === 'RESTART_HTTP_403'));
});

test('decideRestart refuses without allowRestart', () => {
  assert.equal(decideRestart({ config: { allowRestart: false }, dshNeedsRestart: false, pluginFailed: 0 }).code, 'RESTART_NOT_ALLOWED');
  assert.equal(decideRestart({ config: { allowRestart: true }, dshNeedsRestart: false, pluginFailed: 1 }).code, 'PLUGIN_UPDATES_FAILED');
  assert.equal(decideRestart({ config: { allowRestart: true }, dshNeedsRestart: true, pluginFailed: 0 }).kind, 'trigger');
});

test('lock: second concurrent acquisition is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uo-lock-'));
  try {
    const lock = createRunLock({ stateDir: dir });
    await lock.acquire('run-1');
    await assert.rejects(() => lock.acquire('run-2'), (e) => e instanceof AlreadyRunningError);
    await lock.release('run-1');
    await lock.acquire('run-2');
    await lock.release('run-2');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('report persists and formats', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uo-report-'));
  try {
    const report = await runMaintenanceLike();
    await writeReport(dir, report);
    const loaded = await readLastReport(dir);
    assert.equal(loaded.runId, report.runId);
    const text = formatReport(loaded);
    assert.match(text, /restart/i);
    assert.match(text, /Updated:/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('manual updates (e.g. dshmarket self-update) are reported but never applied', async () => {
  const backend = happyBackend({
    checkUpdates: async () => ({
      checked: 3,
      packages: [{ name: 'plug-a', installedVersion: '1.0.0', latestVersion: '1.1.0' }],
      manualUpdates: [{ name: 'dshmarket', from: '1.88.2', to: '1.88.3', reason: 'update from Market page' }],
    }),
    updatePlugin: async (name) => {
      if (name === 'dshmarket') throw new Error('should never update dshmarket');
      return { ok: true, installedVersion: '1.1.0' };
    },
  });
  const report = await runMaintenance({ backend, config: baseConfig });
  assert.equal(report.manualUpdates.length, 1);
  assert.equal(report.manualUpdates[0].name, 'dshmarket');
  assert.ok(!report.updates.some((u) => u.name === 'dshmarket'), 'dshmarket must not be auto-updated');
  assert.equal(report.summary.plugins.updated, 1);
  assert.match(formatReport(report), /Manual updates \(not applied automatically\)/);
  assert.match(formatReport(report), /dshmarket.*1\.88\.2.*1\.88\.3/s);
});

test('git-source and dshmarket updates are reported as manual, never auto-applied', async () => {
  const backend = happyBackend({
    listPlugins: async () => ({ plugins: [
      { name: 'plug-a', version: '1.0.0' },
      { name: 'git-plugin', version: '3.1.1' },
      { name: 'dshmarket', version: '1.88.2' },
    ] }),
    checkUpdates: async () => ({
      checked: 3,
      packages: [{ name: 'plug-a', installedVersion: '1.0.0', latestVersion: '1.1.0' }],
      manualUpdates: [
        { name: 'git-plugin', from: 'a5655d9e', to: '913ed9e', reason: 'git source: update via Market page' },
        { name: 'dshmarket', from: '1.88.2', to: '1.88.3', reason: 'update from Market page' },
      ],
    }),
    updatePlugin: async (name) => {
      if (name !== 'plug-a') throw new Error(`${name} must not be auto-updated`);
      return { ok: true, installedVersion: '1.1.0' };
    },
  });
  const report = await runMaintenance({ backend, config: baseConfig });
  assert.equal(report.manualUpdates.length, 2);
  assert.ok(!report.updates.some((u) => u.name === 'git-plugin' && u.action === 'updated'));
  assert.ok(!report.updates.some((u) => u.name === 'dshmarket' && u.action === 'updated'));
  assert.equal(report.summary.plugins.updated, 1);
  const text = formatReport(report);
  assert.match(text, /git-plugin.*a5655d9e.*913ed9e/s);
  assert.match(text, /dshmarket.*1\.88\.2.*1\.88\.3/s);
});

test('applyRestartPrompt records accepted / declined / degraded without touching main report', () => {
  const report = {
    schemaVersion: 1, runId: 'x', status: 'completed', finalState: 'up-to-date',
    steps: { market: { name: 'market', status: 'ok', detail: null }, plugins: { name: 'plugins', status: 'ok', detail: null }, dsh: { name: 'dsh', status: 'up-to-date', detail: null }, restart: { name: 'restart', status: 'skipped', detail: null } },
    summary: { plugins: { total: 1, checked: 1, updatable: 0, updated: 0, upToDate: 1, failed: 0, skipped: 0 } },
    updates: [], manualUpdates: [], restartPrompt: { status: 'not-asked', choice: null, detail: null }, errors: [],
  };
  const snapshot = JSON.stringify({ steps: report.steps, summary: report.summary, updates: report.updates, errors: report.errors });
  applyRestartPrompt(report, { status: 'accepted', choice: 'immediate', detail: 'quit and reopen DSH' });
  assert.equal(report.restartPrompt.status, 'accepted');
  assert.equal(report.restartPrompt.choice, 'immediate');
  assert.match(restartPromptHint(report), /quit and reopen DSH/);
  assert.equal(JSON.stringify({ steps: report.steps, summary: report.summary, updates: report.updates, errors: report.errors }), snapshot, 'main report must not change');
  applyRestartPrompt(report, { status: 'degraded', detail: 'no agent' });
  assert.equal(report.restartPrompt.status, 'degraded');
  assert.match(restartPromptHint(report), /Restart hint: no agent/);
  applyRestartPrompt(report, { status: 'declined', choice: 'later' });
  assert.equal(report.restartPrompt.status, 'declined');
  assert.equal(restartPromptHint(report), '');
});

test('defaults for periodic interval and prompt timeout are sane', () => {
  assert.equal(DEFAULT_CHECK_INTERVAL_MS, 6 * 60 * 60 * 1000);
  assert.equal(DEFAULT_RESTART_PROMPT_TIMEOUT_MS, 60000);
});

async function runMaintenanceLike() {
  return runMaintenance({ backend: happyBackend(), config: baseConfig });
}
