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
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  runMaintenance,
  createRunLock,
  writeReport,
  readLastReport,
  formatReport,
  AlreadyRunningError,
  errorText,
  truncate,
} from './core.js';

// Tool-authoring helpers are shipped with the DSH installation, NOT in the
// profile's node_modules, so a plain `import('@deepseek-ai/dsh-tools')` from
// this bundle cannot resolve them. Load them from the installation anchor via
// createRequire (works inside app.asar under the Electron runtime).
let defineTool = null;
let createUserMessage = (text) => [{ type: 'text', text: String(text) }];
try {
  const anchor = process.env.DSH_INSTALL_DIR
    ? join(process.env.DSH_INSTALL_DIR, 'package.json')
    : null;
  if (anchor) {
    const req = createRequire(anchor);
    const tools = req('@deepseek-ai/dsh-tools');
    defineTool = tools.defineTool ?? null;
    const llm = req('@deepseek-ai/dsh-llm');
    if (typeof llm.createUserMessage === 'function') createUserMessage = llm.createUserMessage;
  }
} catch {
  /* agent tool will be skipped; HTTP routes and service still work */
}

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

    /** Step 2b — which installed plugins have a newer compatible version. */
    async checkUpdates() {
      const packages = [];
      try {
        const pm = manager();
        const bundles = await pm.listBundles();
        const candidates = (bundles ?? []).filter((b) =>
          b && b.installed && b.availability !== 'missing'
          && b.update === 'registry' && !b.official && b.name !== MARKET_PACKAGE);

        for (const b of candidates) {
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
            // A single failed lookup must not abort the whole check.
            packages.push({
              name: b.name,
              source: 'npm',
              installedVersion: b.version ?? null,
              latestVersion: null,
              checkError: truncate(errorText(error), 300),
            });
          }
        }
        return { checked: candidates.length, packages };
      } catch (error) {
        return { error: errorText(error) };
      }
    },

    /** Step 2c — update exactly one plugin, then verify on disk. */
    async updatePlugin(name, { to }) {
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

    /** Step 4 — request a restart through the market's guarded endpoint. */
    async requestRestart({ runId } = {}) {
      if (desktopManaged) {
        return {
          ok: false,
          code: 'RESTART_UNAVAILABLE',
          message: 'this Desktop shell owns the application lifecycle; the market restart API is disabled here — quit and reopen DeepSeek Harness to complete the update',
          detail: 'desktop-managed',
        };
      }
      if (config.allowRestart !== true) {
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
  };
  const runner = createRunner(ctx, resolved);

  // Expose a service so other plugins can drive or inspect the flow in-process.
  ctx.provide('dshUpdateOrchestrator', runner);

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
    if (!defineTool || !ctx.tools?.register) throw new Error('dsh-tools is unavailable in this host');
    const tool = defineTool({
      name: 'dsh_update_orchestrator',
      description: 'Run the guarded DSH maintenance sequence: verify the plugin market, update every updatable profile plugin one at a time, check DSH, then request a restart. Fail-closed when the market is unavailable. Use action "status" to read the last report without running anything.',
      parameters: {
        action: {
          type: 'string',
          enum: ['run', 'status'],
          default: 'run',
          description: '"run" executes the full sequence; "status" returns the last report and whether a run is in progress.',
        },
      },
      output: {
        schema: { type: 'json' },
        render: (args, value) => createUserMessage(typeof value === 'string' ? value : JSON.stringify(value, null, 2)).content,
      },
      timeoutMs: 10 * 60 * 1000,
      isConcurrencySafe: () => false,
      async execute(args) {
        const action = args?.action ?? 'run';
        if (action === 'status') {
          const s = await runner.status();
          return { busy: s.busy, report: s.report, text: s.text };
        }
        const report = await runner.run();
        return { status: report.status, finalState: report.finalState, report, text: formatReport(report) };
      },
    });
    const dispose = ctx.tools.register(tool);
    ctx.effect(() => () => dispose?.(), 'dsh-update-orchestrator: tool');
  } catch (error) {
    // The HTTP routes and the injected service still work without the tool.
    ctx.logger?.warn?.(`[dsh-update-orchestrator] agent tool not registered: ${errorText(error)}`);
  }
}
