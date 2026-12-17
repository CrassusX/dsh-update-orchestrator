# DSH update orchestrator

A Host-only DeepSeek Harness plugin that runs one guarded maintenance pass over
the current profile and reports exactly what happened.

The flow is strictly ordered and fail-closed:

1. **Market check.** `dshmarket` must be installed and enabled in the profile
   manifest, its service row must be loaded, and `GET /dsh-market/status` must
   answer with a live Market. If not, the run ends as `market-unavailable` and
   nothing is updated.
2. **Plugin updates.** The installed profile plugins are read from the profile's
   own manifests. Every plugin that is updatable is checked against the Market's
   update API (with the public API's REST endpoints as a fallback). Updates run
   **one at a time, in order**, through the Market's guarded endpoint, and each
   result is verified against the version on disk. A failure is recorded with
   its reason and the remaining plugins still run.
3. **DSH update.** Only after the plugin pass has settled. The plugin never
   replaces the DSH runtime itself; it checks the runtime version on disk
   against the Desktop updater's journal when one is configured, and otherwise
   reports `skipped` with the reason. When a newer runtime is present on disk,
   the step reports `pending-restart`.
4. **Restart.** Triggered only when the configuration allows a process restart
   (`allowRestart: true` and the Desktop shell is not the owner). The restart
   is requested through the Market's own guarded restart endpoint
   (`POST /dsh-market/restart`), which performs its own policy checks. The
   plugin asserts the `202` acknowledgement with the same boot id it was
   running under; it never sends a signal or spawns a process itself.

Only one run may be in flight. A second attempt — tool call or HTTP request —
is refused immediately (`ALREADY_RUNNING`) instead of queueing. The last report
is kept on disk so it survives the restart it triggered.

## Use

- Agent tool `dsh_update_orchestrator` with `action: "run"` (or `"status"` to
  read the last report). The call returns only when the run has settled.
- `GET http://127.0.0.1:<host-port>/dsh-update-orchestrator/last` — last report.
- `POST http://127.0.0.1:<host-port>/dsh-update-orchestrator/run` — same run,
  same lock, with a bounded request timeout.

The tool requires `danger-full-access` (the DSH tool permission rule), because
it installs packages into the profile.

## Configuration

All fields are optional and live under the row's `config`:

| Field | Default | Meaning |
|---|---|---|
| `allowRestart` | `false` | Permit the restart step. Must be set explicitly. |
| `updateDsh` | `true` | Check the on-disk runtime version before restarting. |
| `marketBasePath` | `/dsh-market/api/v1` | Public update API base, relative to the Host origin. |
| `marketLegacyBasePath` | `/dsh-market` | Market base used for status and restart. |
| `lockStaleMs` | `600000` | Age after which a lock left by another process is considered stale. |
| `dshRuntimeFile` | `""` | Absolute path to the runtime descriptor that publishes the DSH version on disk. |
| `stateDir` | `~/.dsh/updates/orchestrator` | Where the lock and `last-report.json` live. |

## Known limits

- The Desktop shell (Electron main) owns the application lifecycle and the
  official updater; the Market API reports `restart.supported: false` there,
  so the restart step returns `restart-unavailable` instead of faking one.
- The plugin does not download or install DSH releases. Updating DSH under a
  Desktop install is the Desktop updater's job; the step reports what it can
  observe and marks the pipeline `needs-restart` when a new runtime is on disk.
- Changing the plugin list changes `state.json`'s `updated` marks, which is why
  the plugin reads installed versions from `package.json` / `node_modules`
  rather than from the Market UI.
