# Agent installation guide

For other tasks, use [the documentation index](docs/README.md) to select the
relevant guide.

Use this guide when a user asks an Agent to install, update, verify, or remove
`dsh-opencode-free`.

## Safety

- Always install or update `dsh-opencode-free` in both DSH profiles, `desktop`
  and `web`, even when only one is active or the request names only one.
  Confirm the DSH home first; if a profile is missing, report it rather than
  silently creating or changing another profile.
- Use the pinned `v0.10.0` release assets for a first install, never a moving branch.
- Never print API keys, credential stores, or request bodies.
- Do not start, stop, or restart DSH without explicit permission.
- Preserve the DSH profile, unrelated plugins, and stored credentials.
- Do not delete any DSH profile during install, update, verification, or uninstall.

## Git workflow

Use this workflow when changing the repository; installation requests do not
need it.

- `main` is the mainline. Keep it releasable and do not commit feature work
  directly to it.
- Start each feature, fix or documentation change on its own branch from
  `main` (`feat/...`, `fix/...`, `docs/...`), commit in logical chunks with
  focused messages, and push the branch.
- Keep unrelated changes out of the branch. Run the checks relevant to the
  change before committing; if the full suite has pre-existing or
  environment-only failures, report them separately rather than folding them
  into the change.
- Merge the branch back into `main` after it passes and push `main`. `origin`
  is the fork remote; push there unless the user names another remote.

## Detect the installation

This plugin release supports only DeepSeek Harness `0.3.0-rc.5`. Run
`dsh --version` first and stop on any other version; do not upgrade DSH or
ignore peer dependency warnings without explicit permission.

`0.2.0-rc.1` and `0.2.0-rc.2` are deliberately NOT in that range, and the peer pin is exact
rather than a union on purpose. rc.1 and rc.2 differ in how a request context
reaches the provider: pi-ai 0.86+ normalises a legacy `Context` into a
`TranscriptContext`, and only that form reaches a provider at all, so a gate
that writes `context.tools` works on one and is silently discarded on the
other. A range spanning both would advertise the union of two behaviours only
one of which has ever been observed here, and would make CI's typecheck
resolve to whichever release matched that day.

Check whether the plugin is already installed in both DSH profiles (`desktop`
and `web`). When it is already listed, use update in that profile instead of
installing again, and keep both profiles on the same requested version.

## Existing DSH CLI

When `dsh`, Node.js, and pnpm are already available, install the pinned npm
package in both profiles:

```sh
for profile in desktop web; do
  dsh plugin --profile "$profile" add dsh-opencode-free@0.10.0
done
```

Update both profiles with:

```sh
for profile in desktop web; do
  dsh plugin --profile "$profile" update dsh-opencode-free
done
```

Uninstall the current package from both profiles with:

```sh
for profile in desktop web; do
  dsh plugin --profile "$profile" remove dsh-opencode-free
done
```

## Desktop profile install (DSH Desktop)

DSH Desktop composes profiles under a home directory — `~/.dsh/profiles/<name>/`,
relocated to `$DSH_HOME/profiles/<name>/` when `DSH_HOME` is set. **Resolve it
before copying anything**; guessing puts the tarball somewhere `pnpm install`
will not see it, and the failure looks like a missing file rather than a wrong
directory.

```sh
DSH_ROOT="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_ROOT/profiles/desktop"    # or .../profiles/web
```

Install the same tarball into both profiles (`desktop` and `web`):

1. `pnpm pack` the plugin from the target release commit into a tarball (or
   download the pinned release tarball).
2. Copy the tarball into `$PROFILE_DIR`.
3. Add `"dsh-opencode-free": "file:./dsh-opencode-free-0.10.0.tgz"` to
   `$PROFILE_DIR/package.json` `dependencies` and add `dsh-opencode-free`
   to its `dsh.profile.bundles` array.
4. Run `pnpm install` in `$PROFILE_DIR`.
5. The user must restart DSH once for the plugin to load.

The `file:` specifier is relative, so the tarball must sit in the same
directory as that `package.json` — not in the repository you packed from.
The installed tarball is a copy, not a link to the worktree; repack and
reinstall it after later source changes.

Always stage both profiles. A plugin built for a newer DSH can be installed
into both profiles while the old DSH is still running, but it loads only after
the user updates DSH and restarts it. Do not bypass compatibility checks,
request a version exemption, or restart DSH on the user's behalf.

v1 carries no persisted login: credentials resolve from the plugin row's
`config.apiKey`, then `OPENCODE_API_KEY`, then the active local OpenCode account
(read-only `opencode.db`, enabled unless `useOpenCodeAccount: false`), and finally
the anonymous `public` tier. The plugin never writes OpenCode's credential store.
Never edit any credential store by hand while the plugin runs.

## Verify

For the existing CLI path, verify each profile:

```sh
for profile in desktop web; do
  dsh plugin --profile "$profile" list dsh-opencode-free --depth 0
  dsh --profile "$profile" --dump-config | grep -cE '^[[:space:]]*- id: opencode-free$'
done
```

Success requires:

1. Both `desktop` and `web` list the requested package version exactly once.
2. The `opencode-free` count is `1` in each installed or updated profile, and
   `0` in each uninstalled profile. Never run `--dump-config` without the
   count: the full dump prints plugin settings, including a stored
   `config.apiKey`.
3. No unrelated profile or plugin changed.
4. A running DSH process was not restarted by the operation.

Do not treat a `peers check` for one profile as the completion test; both
`desktop` and `web` must be verified.
If the user authorizes a live check, restart DSH manually, open the model
picker, and verify the `opencode-zen-free` provider and its models are
selectable. Only when the user explicitly requests a quota-consuming live
check, ask the Agent to send one short message with a Zen free model and
confirm the reply. Never promise anonymous success: the anonymous tier is
a shared per-egress-IP bucket that upstream gates without notice; if the
live check fails gated, point to the key setup in [the usage guide](docs/usage.md#optional-zen-key)
instead of retrying installation. For key verification or whole-catalogue cache
recovery, read the corresponding steps and authorization limits in
[the usage guide](docs/usage.md) before acting.

## Failure handling

On any failure, report the sanitized command error, DSH version, the state of
both `desktop` and `web` profiles, requested release, installation mode, what
changed, cleanup status, and what remains unverified. Do not patch DSH, switch
to another paid route, wipe credentials, delete a profile, or claim success
from a partial check.

## Releases

For every release request (including patch releases and requests to tag a release),
read and execute [the release checklist](docs/release.md) through its completion
gate (R5). A pushed tag alone is incomplete. A narrower request to prepare files
or edit documentation does not authorize publication; report any pending steps.

## DSH upgrades

To evaluate a new DSH release or move the plugin to it (development, not an install
request), follow [`docs/upgrade.md`](docs/upgrade.md). Evaluation does not authorize a
release, and an Agent runs the live compat run only when the user has asked for it. A run
that exits `2` is incomplete: never report it as passing.

## Engineering standards

When changing code, reviewing contributions, or preparing a release, read
[the engineering standards](docs/standards.md) and
[the evidence-backed gaps](docs/standards-gap.md). Follow the applicable rule IDs;
report verification limits and keep unrelated gap fixes out of scope.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues for `x5427876/dsh-opencode-free`. Before creating, reading, claiming, or resolving work, read `docs/agents/issue-tracker.md`.

### Triage labels

Use the five configured GitHub labels. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `CONTEXT.md` plus `docs/adr/`. See `docs/agents/domain.md`.
