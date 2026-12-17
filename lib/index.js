/**
 * dsh-update-orchestrator — Host plugin entry.
 *
 * Exposes one agent tool and two loopback routes that run the guarded
 * maintenance sequence from lib/core.js. All effects are routed through a
 * backend backed by the in-process official plugin manager, so no HTTP
 * authentication or package-manager shelling is needed for the read/update
 * steps. The market (dshmarket) is used as the fail-closed gate.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  runMaintenance,
  createRunLock,
  writeReport,
  readLastReport,
  formatReport,
  applyRestartPrompt,
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_RESTART_PROMPT_TIMEOUT_MS,
  AlreadyRunningError,
  errorText,
  truncate,
} from './core.js';

// The tool is declared by hand instead of importing @deepseek-ai/dsh-tools:
// that package ships with the DSH installation, not with this profile, so it
// cannot be imported from a profile-installed bundle. A ToolDefinition is a
// plain object; `defineTool` only compiles schemas and validates arguments,
// which we do here directly. This keeps the tool registration dependency-free.
const textBlock = (text) => [{ type: 'text', text: String(text) }];

export const name = 'dsh-update-orchestrator';
export const inject = ['tools'];

const MARKET_PACKAGE = 'dshmarket';

const json = (res, status, body) => {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(body));
};

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Read a JSON file quietly; returns null when missing or malformed. */
async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Semver-ish greater-than, good enough to choose the newest published version. */
function versionGt(a, b) {
  const parse = (v) => String(v ?? '').split(/[.-]/).slice(0, 3).map((n) => {
    const m = /^(\d+)/.exec(n);
    return m ? Number(m[1]) : 0;
  });
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i];
  }
  return false;
}

const isPrerelease = (v) => /-[0-9A-Za-z]/.test(String(v ?? ''));

/** Resolve the profile directory and the DSH installation directory. */
function locate(ctx) {
  const profileDir = process.env.DSH_PROFILE_DIR
    || (ctx.get('profileContext') && ctx.get('profileContext').dir)
    || join(homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop');
  const installDir = process.env.DSH_INSTALL_DIR || null;
  return { profileDir, installDir };
}

/** Whether this Host process is owned by an Electron/Desktop shell. */
function detectDesktopManaged(ctx) {
  if (process.env.DSH_PROFILE === 'desktop') return true;
  try {
    return ctx.get('desktopProfiles') !== undefined || process.versions?.electron !== undefined;
  } catch {
    return false;
  }
}

/**
 * Build the backend from the live Host context.
 * The caller passes `config` (resolved plugin config).
 */
export function createHostBackend(ctx, config, options = {}) {
  const { profileDir, installDir } = locate(ctx);
  const desktopManaged = options.desktopManaged ?? detectDesktopManaged(ctx);
  const manager = () => ctx.get('pluginManager');

  /**
   * Same-origin in-process HTTP to the market's public v1 update API. This is
   * the mechanism the market itself documents for plugin-owned update surfaces:
   * it handles registry AND git sources, release-age policy, rollback, and the
   * restart guard, so we do not reimplement any of that here.
   * Returns { status, body } or null when no bridge/host is available.
   */
  async function apiFetch(method, path, body) {
    try {
      const origin = ctx.get('webServer')?.getOrigin?.() ?? null;
      const connection = ctx.get('connection');
      if (!origin || !connection?.fetch) return null;
      const res = await connection.fetch({
        method,
        url: `${origin}${path}`,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const status = res?.status ?? 0;
      let parsed = null;
      try {
        if (typeof res?.json === 'function') parsed = await res.json();
        else {
          const text = typeof res?.text === 'function' ? await res.text() : (res?.body ?? '');
          parsed = JSON.parse(typeof text === 'string' ? text : String(text));
        }
      } catch {
        parsed = null;
      }
      return { status, body: parsed };
    } catch {
      return null;
    }
  }

  return {
    config,
    desktopManaged,
    profileDir,

    /** Step 1 — fail-closed market gate. */
    async resolveMarket() {
      try {
        const pm = manager();
        if (!pm || typeof pm.listBundles !== 'function') {
          return { ready: false, detail: 'official plugin manager service is not mounted' };
        }
        const bundles = await pm.listBundles();
        const market = (bundles ?? []).find((b) => b && (b.name === MARKET_PACKAGE || b.name === 'dsh-market'));
        if (!market) {
          return { ready: false, detail: `${MARKET_PACKAGE} is not present in the profile bundle list` };
        }
        if (!market.installed || market.availability === 'missing') {
          return { ready: false, detail: `${MARKET_PACKAGE} is declared but its files are missing` };
        }
        // Read the installed manifest for the real version (listBundles may omit it).
        let manifest = null;
        try {
          manifest = await readJson(join(profileDir, 'node_modules', MARKET_PACKAGE, 'package.json'));
        } catch {
          /* handled below */
        }
        const version = market.version ?? manifest?.version ?? null;
        if (!version) {
          return { ready: false, detail: `${MARKET_PACKAGE} is installed but has no readable version` };
        }
        return {
          ready: true,
          marketVersion: version,
          detail: `dshmarket ${version} (${market.availability})`,
          service: 'pluginManager',
        };
      } catch (error) {
        return { ready: false, detail: `plugin market check failed: ${errorText(error)}` };
      }
    },

    /** Step 2a — installed profile plugins (name + version). */
    async listPlugins() {
      try {
        const pm = manager();
        const bundles = await pm.listBundles();
        const plugins = (bundles ?? [])
          .filter((b) => b && b.installed && b.availability !== 'missing' && b.name !== MARKET_PACKAGE && !b.official)
          .map((b) => ({ name: b.name, version: b.version ?? null, source: b.source ?? null }));
        return { plugins };
      } catch (error) {
        return { error: errorText(error) };
      }
    },

    /**
     * Step 2b — which installed plugins have a newer compatible version.
     * Primary source is the market's public v1 summary, which covers both
     * registry and git sources. The plugin-manager registry walk is a fallback
     * for hosts where the market API bridge is unavailable.
     */
    async checkUpdates() {
      // Primary: dshmarket v1 summary (registry + git, with the checked count).
      const api = await apiFetch('GET', '/dsh-market/api/v1/updates/summary?force=1');
      if (api && api.status === 200 && Array.isArray(api.body?.packages)) {
        const packages = [];
        const manualUpdates = [];
        for (const p of api.body.packages) {
          if (!p || typeof p.name !== 'string') continue;
          if (p.name === MARKET_PACKAGE) {
            manualUpdates.push({
              name: p.name,
              from: p.installedVersion ?? null,
              to: p.latestVersion ?? null,
              reason: 'dshmarket self-update is intentionally not applied automatically; update it from the Market page',
            });
            continue;
          }
          packages.push({
            name: p.name,
            source: p.source === 'git' ? 'git' : 'npm',
            installedVersion: p.installedVersion ?? null,
            latestVersion: p.latestVersion ?? null,
          });
        }
        this.updateVia = 'market-api';
        return { checked: api.body.checked ?? packages.length + manualUpdates.length, packages, manualUpdates };
      }

      // Fallback: walk registry bundles via the official plugin manager.
      const packages = [];
      const manualUpdates = [];
      try {
        const pm = manager();
        const bundles = await pm.listBundles();
        const candidates = (bundles ?? []).filter((b) =>
          b && b.installed && b.availability !== 'missing'
          && b.update === 'registry' && !b.official);

        for (const b of candidates) {
          if (b.name === MARKET_PACKAGE) {
            manualUpdates.push({
              name: MARKET_PACKAGE,
              from: b.version ?? null,
              to: null,
              reason: 'dshmarket self-update is intentionally not applied automatically; update it from the Market page',
            });
            continue;
          }
          try {
            const list = await pm.listVersions(b.name);
            if (!list || list.status !== 'listed' || !Array.isArray(list.versions)) continue;
            const newest = list.versions
              .filter((v) => v && !v.deprecated && !v.incompatible && !isPrerelease(v.version) && versionGt(v.version, list.installed ?? b.version))
              .sort((x, y) => (versionGt(y.version, x.version) ? 1 : -1))[0];
            if (newest) {
              packages.push({
                name: b.name,
                source: 'npm',
                installedVersion: list.installed ?? b.version ?? null,
                latestVersion: newest.version,
              });
            }
          } catch (error) {
            packages.push({
              name: b.name,
              source: 'npm',
              installedVersion: b.version ?? null,
              latestVersion: null,
              checkError: truncate(errorText(error), 300),
            });
          }
        }
        this.updateVia = 'plugin-manager';
        return { checked: candidates.length, packages, manualUpdates };
      } catch (error) {
        return { error: errorText(error) };
      }
    },

    /**
     * Step 2c — update exactly one plugin, then verify on disk. Registry and
     * git sources both go through the market's v1 API when available (it owns
     * the git-commit spec and rollback logic); otherwise the plugin manager's
     * updateBundle handles registry sources.
     */
    async updatePlugin(name, { to }) {
      if (this.updateVia === 'market-api') {
        const started = await apiFetch('POST', '/dsh-market/api/v1/updates', { packageName: name });
        if (!started) return { ok: false, code: 'UPDATE_FAILED', message: 'market update bridge unavailable' };
        if (started.status === 202) {
          const operationId = started.body?.operationId;
          if (!operationId) return { ok: false, code: 'UPDATE_FAILED', message: 'market accepted the update without an operation id' };
          const deadline = Date.now() + 5 * 60 * 1000;
          let operation = null;
          while (Date.now() < deadline) {
            await sleep(300);
            const polled = await apiFetch('GET', `/dsh-market/api/v1/operations?operationId=${encodeURIComponent(operationId)}`);
            operation = polled?.body?.operation ?? null;
            if (!operation) return { ok: false, code: 'UPDATE_FAILED', message: 'update operation disappeared from the market' };
            const state = operation.state;
            if (state === 'succeeded' || state === 'failed' || state === 'cancelled' || state === 'rolled-back') break;
          }
          const state = operation?.state ?? 'unknown';
          if (state !== 'succeeded') {
            const code = operation?.failure?.code ?? `UPDATE_${state.toUpperCase()}`;
            return { ok: false, code, message: truncate(operation?.failure?.message ?? `update ended in state ${state}`, 600) };
          }
          const installedVersion = await this.readInstalledVersion(name);
          return {
            ok: true,
            installedVersion,
            detail: `market update succeeded (${operation?.outcome?.restartRequired ? 'restart required' : 'no restart required'})`,
            restartRequired: operation?.outcome?.restartRequired === true,
          };
        }
        const code = started.body?.failure?.code ?? `UPDATE_HTTP_${started.status}`;
        return { ok: false, code, message: truncate(started.body?.failure?.message ?? started.body?.error ?? `market answered HTTP ${started.status}`, 600) };
      }
      try {
        const pm = manager();
        const result = await pm.updateBundle(name, to);
        const application = result?.result?.application ?? result?.application ?? null;
        if (result?.result?.step === 'check' || result?.step === 'check') {
          return { ok: false, code: 'UPDATE_REJECTED', message: truncate(result?.result?.error ?? 'target rejected at check', 600) };
        }
        if (application === 'failed') {
          return { ok: false, code: 'UPDATE_FAILED', message: truncate(result?.result?.error ?? 'update failed', 600) };
        }
        const installedVersion = await this.readInstalledVersion(name);
        return {
          ok: true,
          installedVersion,
          detail: `updateBundle → ${application ?? 'applied'}`,
          restartRequired: application === 'restart-required',
        };
      } catch (error) {
        return { ok: false, code: 'UPDATE_FAILED', message: errorText(error) };
      }
    },

    async readInstalledVersion(name) {
      const manifest = await readJson(join(profileDir, 'node_modules', name, 'package.json'));
      return manifest?.version ?? null;
    },

    /** Step 3 — check the running DSH version against the newest npm release. */
    async checkDsh({ previousVersion } = {}) {
      const runningVersion = previousVersion
        ?? (await readJson(installDir ? join(installDir, 'package.json') : ''))?.version
        ?? null;
      if (!runningVersion) {
        return {
          status: 'skipped',
          detail: 'running DSH version could not be resolved; update check skipped',
          runningVersion: null,
          onDiskVersion: null,
        };
      }
      let latest = null;
      try {
        const web = ctx.get('web');
        if (web && typeof web.fetch === 'function') {
          const res = await web.fetch({ url: 'https://registry.npmjs.org/@deepseek-ai%2fdsh/latest' });
          const text = typeof res?.text === 'function' ? await res.text() : (res?.body ?? '');
          const parsed = JSON.parse(typeof text === 'string' ? text : String(text));
          latest = parsed?.version ?? null;
        }
      } catch (error) {
        return {
          status: 'skipped',
          detail: `DSH update source unreachable: ${errorText(error)}`,
          runningVersion,
          onDiskVersion: runningVersion,
        };
      }
      if (latest && versionGt(latest, runningVersion)) {
        return {
          status: 'update-pending',
          detail: `DSH ${latest} is available (running ${runningVersion}); the host updater or an operator must apply it, and it takes effect at restart`,
          runningVersion,
          onDiskVersion: runningVersion,
          targetVersion: latest,
        };
      }
      return {
        status: 'up-to-date',
        detail: `DSH ${runningVersion} is current${latest ? ` (npm latest ${latest})` : ''}`,
        runningVersion,
        onDiskVersion: runningVersion,
        targetVersion: latest ?? null,
      };
    },

    /**
     * Step 4 — request a restart through the market's guarded endpoint.
     * `authorized` is set when the user actively chose [立即重启] in the prompt;
     * that click is the authorization, so the default allowRestart:false does
     * not block it. Step 4 itself still runs with authorization:false.
     */
    async requestRestart({ runId, authorized = false } = {}) {
      if (desktopManaged) {
        return {
          ok: false,
          code: 'RESTART_UNAVAILABLE',
          message: 'this Desktop shell owns the application lifecycle and the market restart API is disabled here — quit DeepSeek Harness completely and reopen it to apply the updates',
          detail: 'desktop-managed',
        };
      }
      if (!authorized && config.allowRestart !== true) {
        return {
          ok: false,
          code: 'RESTART_NOT_ALLOWED',
          message: 'restart is disabled in plugin configuration',
        };
      }
      try {
        const origin = ctx.get('webServer')?.getOrigin?.() ?? null;
        const connection = ctx.get('connection');
        if (!origin || !connection?.fetch) {
          return { ok: false, code: 'RESTART_UNAVAILABLE', message: 'no in-process HTTP bridge to request a restart' };
        }
        const res = await connection.fetch({
          method: 'POST',
          url: `${origin}/dsh-market/api/v1/restart`,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        if (res.status === 202) {
          const body = await res.json().catch(() => ({}));
          return { ok: true, bootId: body?.result?.boot ?? null, detail: 'market accepted the restart (HTTP 202)' };
        }
        return { ok: false, code: `RESTART_HTTP_${res.status}`, message: `restart endpoint answered HTTP ${res.status}` };
      } catch (error) {
        return { ok: false, code: 'RESTART_TRIGGER_FAILED', message: errorText(error) };
      }
    },
  };
}

/**
 * Ask the user whether to restart after a completed run. The user's click is
 * the authorization for a non-Desktop restart. Any failure (no agent, a
 * delegated/subagent caller, timeout, aborted signal) degrades gracefully: it
 * only writes report.restartPrompt and never touches the main report body.
 */
export async function promptForRestart(ctx, config, report, exec, backend) {
  if (!config.promptRestart || !report) return report;
  // Only prompt on a completed pass; an aborted market gate has nothing to restart for.
  if (report.status === 'aborted') return report;
  const questions = ctx.get('userQuestions');
  const agent = exec?.agent;
  if (!questions || typeof questions.ask !== 'function' || !agent || !exec?.signal) {
    return applyRestartPrompt(report, {
      status: 'degraded',
      detail: 'no interactive agent available (scheduled run or subagent); restart DSH yourself to apply any updates',
    });
  }
  try {
    const result = await questions.ask({
      questions: [{
        id: 'restart',
        header: '重启 DSH',
        question: '更新流程已完成，是否现在重启 DSH 让更新生效？',
        options: [
          { label: '立即重启', description: backend?.desktopManaged ? 'Desktop 环境会给出手动退出并重开的指引' : '以本次点击为授权，调用市场重启端点' },
          { label: '稍后', description: '不重启，稍后自行决定' },
        ],
      }],
      agent,
      signal: exec.signal,
      timeoutMs: config.restartPromptTimeoutMs,
    });
    const answer = Array.isArray(result?.answers)
      ? result.answers.find((a) => a && a.id === 'restart')
      : null;
    const selected = Array.isArray(answer?.selected) ? answer.selected : [];
    if (selected.includes('立即重启')) {
      const trigger = await backend.requestRestart({ runId: report.runId, authorized: true });
      return applyRestartPrompt(report, {
        status: 'accepted',
        choice: 'immediate',
        detail: trigger.ok === true
          ? (trigger.detail ?? 'restart accepted by the host')
          : (trigger.message ?? 'restart could not be triggered; restart DSH yourself'),
      });
    }
    return applyRestartPrompt(report, { status: 'declined', choice: 'later', detail: 'user chose to restart later' });
  } catch (error) {
    const code = error?.code ?? '';
    const why = code === 'DELEGATED_CALLER'
      ? 'delegated subagent cannot prompt'
      : error?.name === 'TimeoutError' || /timeout/i.test(errorText(error))
        ? 'prompt timed out'
        : errorText(error);
    return applyRestartPrompt(report, {
      status: 'degraded',
      detail: `${why}; restart DSH yourself to apply any updates`,
    });
  }
}

/** Create the shared runner that both the tool and HTTP routes call. */
export function createRunner(ctx, config) {
  const backend = createHostBackend(ctx, config);
  const lock = createRunLock({
    stateDir: config.stateDir,
    staleMs: config.lockStaleMs,
  });
  const log = (...parts) => {
    ctx.logger?.info?.(`[dsh-update-orchestrator] ${parts.map((p) => String(p)).join(' ')}`);
  };

  async function run() {
    if (await lock.isBusy()) {
      throw new AlreadyRunningError();
    }
    const runId = `uo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await lock.acquire(runId);
    try {
      const report = await runMaintenance({ backend, config, log });
      await writeReport(config.stateDir, report);
      return report;
    } finally {
      await lock.release(runId);
    }
  }

  return {
    run,
    backend,
    /**
     * Scheduled/timer path: no interactive agent, so the prompt degrades in the
     * report with a restart hint instead of asking anyone.
     */
    async runScheduled() {
      if (await lock.isBusy()) return null;
      const id = `uo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await lock.acquire(id);
      try {
        const report = await runMaintenance({ backend, config, log });
        applyRestartPrompt(report, {
          status: 'degraded',
          detail: 'scheduled check has no interactive agent; restart DSH yourself to apply any updates',
        });
        await writeReport(config.stateDir, report);
        return report;
      } finally {
        await lock.release(id);
      }
    },
    async status() {
      const busy = await lock.isBusy();
      const report = await readLastReport(config.stateDir);
      return { busy, report, text: formatReport(report) };
    },
  };
}

/**
 * Host plugin apply(). Registers an agent tool and two loopback routes.
 * `Config` is intentionally omitted: this plugin reads only simple scalars and
 * validates them itself, keeping the row config forward-compatible.
 */
export function apply(ctx, config = {}) {
  const resolved = {
    allowRestart: config.allowRestart === true,
    updateDsh: config.updateDsh !== false,
    lockStaleMs: Number.isFinite(config.lockStaleMs) && config.lockStaleMs > 0 ? config.lockStaleMs : 600000,
    stateDir: typeof config.stateDir === 'string' && config.stateDir
      ? config.stateDir
      : join(homedir(), '.dsh', 'updates', 'orchestrator'),
    promptRestart: config.promptRestart !== false,
    restartPromptTimeoutMs: Number.isFinite(config.restartPromptTimeoutMs) && config.restartPromptTimeoutMs > 0
      ? config.restartPromptTimeoutMs
      : DEFAULT_RESTART_PROMPT_TIMEOUT_MS,
    checkIntervalMs: Number.isFinite(config.checkIntervalMs) && config.checkIntervalMs > 0
      ? config.checkIntervalMs
      : DEFAULT_CHECK_INTERVAL_MS,
  };
  const runner = createRunner(ctx, resolved);

  // Expose a service so other plugins can drive or inspect the flow in-process.
  ctx.provide('dshUpdateOrchestrator', runner);

  // --- Periodic check -----------------------------------------------------
  try {
    const timer = ctx.get('timer');
    if (timer && typeof timer.interval === 'function') {
      const disposeTimer = timer.interval(() => {
        runner.runScheduled().catch((error) => {
          ctx.logger?.warn?.(`[dsh-update-orchestrator] scheduled check failed: ${errorText(error)}`);
        });
      }, resolved.checkIntervalMs);
      ctx.effect(() => () => disposeTimer?.(), 'dsh-update-orchestrator: timer');
      ctx.logger?.info?.(`[dsh-update-orchestrator] periodic check every ${resolved.checkIntervalMs}ms`);
    } else {
      ctx.logger?.warn?.('[dsh-update-orchestrator] no timer service; periodic checks disabled');
    }
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-update-orchestrator] could not schedule periodic check: ${errorText(error)}`);
  }

  // --- HTTP routes (normal DSH session auth) -----------------------------
  try {
    const webServer = ctx.get('webServer');
    if (webServer) {
      const a = webServer.register({
        kind: 'exact',
        path: '/dsh-update-orchestrator/last',
        auth: 'required',
        handler: (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'use GET' });
          runner.status()
            .then((s) => json(res, 200, s))
            .catch((error) => json(res, 500, { error: errorText(error) }));
        },
      });
      const b = webServer.register({
        kind: 'exact',
        path: '/dsh-update-orchestrator/run',
        auth: 'required',
        handler: (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'use POST' });
          runner.run()
            .then((report) => json(res, 200, report))
            .catch((error) => json(res, error instanceof AlreadyRunningError ? 409 : 500, { error: errorText(error) }));
        },
      });
      ctx.effect(() => () => { a(); b(); }, 'dsh-update-orchestrator: routes');
    }
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-update-orchestrator] could not register HTTP routes: ${errorText(error)}`);
  }

  // --- Agent tool --------------------------------------------------------
  try {
    if (!ctx.tools?.register) throw new Error('tool registry is unavailable in this host');
    const tool = {
      name: 'dsh_update_orchestrator',
      description: 'Run the guarded DSH maintenance sequence: verify the plugin market, check all installed plugins for updates via the market (registry and git sources), update them one at a time, check DSH, then offer a restart prompt ([立即重启] / [稍后]) in an interactive session. Periodic checks run automatically at the configured interval. Fail-closed when the market is unavailable. Use action "status" to read the last report without running anything.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['run', 'status'],
            default: 'run',
            description: '"run" executes the full sequence; "status" returns the last report and whether a run is in progress.',
          },
        },
      },
      output: {
        // `{}` is the compiled form of the author-facing `type: 'json'` schema.
        schema: {},
        render: (args, value) => textBlock(typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
      },
      timeoutMs: 10 * 60 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (exec?.signal?.aborted) throw new Error('aborted');
        const action = args?.action ?? 'run';
        if (action === 'status') {
          const s = await runner.status();
          return { busy: s.busy, report: s.report, text: s.text };
        }
        const report = await runner.run();
        const prompted = await promptForRestart(ctx, resolved, report, exec, runner.backend);
        // promptForRestart mutates the report in place and returns the same
        // reference, so always re-persist to capture the prompt outcome.
        await writeReport(resolved.stateDir, prompted);
        return {
          status: prompted.status,
          finalState: prompted.finalState,
          report: prompted,
          // formatReport already appends the restart hint when present.
          text: formatReport(prompted),
        };
      },
    };
    const dispose = ctx.tools.register(tool);
    ctx.effect(() => () => dispose?.(), 'dsh-update-orchestrator: tool');
  } catch (error) {
    // The HTTP routes and the injected service still work without the tool.
    ctx.logger?.warn?.(`[dsh-update-orchestrator] agent tool not registered: ${errorText(error)}`);
  }
}
