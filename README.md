# dsh-opencode-free

**English** | [繁體中文](README.zh-TW.md)

[![npm](https://img.shields.io/npm/v/dsh-opencode-free)](https://www.npmjs.com/package/dsh-opencode-free)
[![CI](https://github.com/x5427876/dsh-opencode-free/actions/workflows/ci.yml/badge.svg)](https://github.com/x5427876/dsh-opencode-free/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Use free [OpenCode Zen](https://opencode.ai/docs/providers) models in DeepSeek
Harness (DSH), without installing OpenCode or running a separate server.
Access is anonymous by default; when local OpenCode accounts are available, the
plugin can list and select one read-only from its detail page, show their daily
(from ~03:00 MSK) and 30-day usage and quota meters, or use an optional Zen API
key.

> [!IMPORTANT]
> **The anonymous path is best effort and may stop working at any time.**
> Zen's documentation says *Free-tier chat models require OpenCode*
> ([Zen docs, "Endpoints"](https://opencode.ai/docs/zen)); this plugin is not
> OpenCode. OpenCode's [terms of service](https://opencode.ai/legal/terms-of-service)
> (effective 2026-11-25) limit use to *your own internal use* and exclude any
> purpose OpenCode does not reasonably intend. Read both and decide whether this
> use fits your situation.
> The stable alternative is a Zen API key, which other clients can use with
> **paid models only**, billed to your account; see [Optional API key](#optional-api-key).

- **Works on the anonymous tier.** Zen's free tier decides by request content
  (tool declarations, an `<env>` block, the TLS cipher list), not only by headers.
  The plugin shapes anonymous requests to match; see
  [what the free tier checks](docs/free-tier-gate.md), with dated measurements.
- **No built-in model list.** The picker follows Zen's official model list: chat
  models whose declared prices are all zero. Refreshes are lazy, and a failed
  refresh keeps the last good list. Hide individual models from the detail page.
- **Account picker and usage.** The detail page lists local OpenCode OAuth
  accounts read-only, selects one in plugin configuration without touching the
  OpenCode database, and shows per-account daily usage (today since ~03:00 MSK)
  and 30-day token usage plus budget/Go quota meters when upstream exposes them;
  free-tier quota has no API and is labeled accordingly. **Check quota** sends
  one minimal request per usable account to show which accounts still answer,
  which report quota exhaustion, and the public IP seen for the check.
- **Native in DSH.** Models appear under **OpenCode Zen Free** with streaming,
  reasoning, tool calls, usage, and cancellation.
- **Availability checks.** The detail page shows probe results and latency. Quota
  limits and gate refusals do not remove models.
- **One release, one DSH.** Each release supports exactly one DSH version.

> [!WARNING]
> This is an unofficial plugin, not affiliated with OpenCode or DeepSeek.
> Anonymous access sends OpenCode CLI-format identity fields from this plugin,
> not the official CLI, and has no third-party access guarantee: upstream changes
> may break it without notice. Anonymous
> quota is shared by callers behind the same egress IP.
>
> The plugin runs with DSH's privileges and wraps process-wide HTTP entry points
> for the Zen inference endpoint. Read [Security and limitations](#security-and-limitations)
> and DSH's [safety notice](https://github.com/deepseek-ai/deepseek-harness/blob/master/SAFETY.md)
> before installing.

## Quick start

### Requirements

| Requirement | Version |
|---|---|
| DeepSeek Harness | `0.4.0-rc.1` (exact) |
| Node.js | `^22.19.0` or `>=24.0.0` |

Each release supports exactly one DSH version. Do not ignore peer dependency
warnings; all four runtime peers are required. For an older release, read its
[GitHub Release](https://github.com/x5427876/dsh-opencode-free/releases) or run
`npm view dsh-opencode-free@<version> peerDependencies`.

### Install

Check your DSH version, then install the pinned package:

```sh
dsh --version
dsh plugin --profile web add dsh-opencode-free@0.11.0
```

Replace `web` with your target profile. If already installed, use the update
command below instead of adding it again.

Verify the package and composed configuration:

```sh
dsh plugin --profile web list dsh-opencode-free --depth 0
dsh --profile web --dump-config | grep -cE '^[[:space:]]*- id: opencode-free$'
```

The package should appear once and the count should be `1`. Never run
`--dump-config` without the count: the full dump prints plugin settings, including a
`config.apiKey` you set.
Restart DSH (or wait for HMR), then choose a model under **OpenCode Zen Free**.

### Update or remove

```sh
dsh plugin --profile web update dsh-opencode-free
dsh plugin --profile web remove dsh-opencode-free
```

## Usage

See the [usage guide](docs/usage.md) for refresh intervals, probe results,
cache recovery, and key verification.

The model picker shows the current catalogue rather than a fixed model list.
Context sizes, image support, and reasoning levels come from each model's
published metadata, except that `deepseek-v4.1-flash-free` is exposed with a
local override of a 330,000-token context window, because its free backend
rejects prompts above roughly that size, and a 128,000-token output cap (the
official catalogue lists 32,000). Failed refreshes preserve the cached list;
without a cache, the plugin falls back to pi-ai's bundled models.

The detail page also shows a local OpenCode account section. Picking an account
(or **Auto**) only writes this plugin's `openCodeAccountId` setting; it never
switches accounts in OpenCode or edits `opencode.db`. Each listed account shows
daily usage (today from 00:00 UTC, about 03:00 MSK; the exact free-tier reset is
not exposed) and 30-day token usage from OpenCode Console and, when available,
quota meters. Both come from the same usage export. Each account's billed cost
is replaced by an estimated saving: DeepSeek tokens use official DeepSeek API
prices effective for each UTC usage day (peak and off-peak hours averaged over
the day), other zero-cost tokens are valued at the paid Zen list price for
the same model, and models without a reference price are excluded from the
total. A totals card below the account list sums today's and the last 30 days'
usage and savings across all accounts. The account data is cached for 5
minutes and the **Refresh usage** button fetches it again; free-tier accounts
have no upstream quota API and show a no-quota-data note. **Check
quota** asks the inference endpoint directly: it sends exactly one minimal
request per usable account (16 output tokens, no retry or channel fallback) and
labels each account **Quota OK**, **Quota exhausted**, or **Check failed** with
a reason. It also looks up the public egress IP once per run from
`opencode.ai/cdn-cgi/trace` (without account credentials) and shows it with
checks that actually ran; a failed lookup only omits the IP. It spends
inference quota only when pressed; opening or refreshing the panel never does,
and the last per-account verdict, check time and IP stay visible with later
usage refreshes. A normal request using a local OpenCode account that receives
a 429 is recovered separately: the plugin first retries once on a fresh
session, then may check and switch to another healthy local account (enabled
by default; see
[Automatic recovery from 429](docs/usage.md#automatic-recovery-from-429)).

On the plugin detail page, enable or hide models and use **Probe now** to check
availability. Reading the model list also triggers a check once per local day.
**Checks send real inference requests and consume quota**, one enabled model at
a time. Results persist across restarts.

Only catalogue withdrawal or explicit model unavailability removes a model;
gate refusals, exhausted quota, invalid keys, and network failures are
inconclusive. See the [catalogue decision rules](docs/adr/0002-catalogue-source-of-truth.md)
for refresh, removal, and cache behavior.

## Optional API key

Key priority: plugin `config.apiKey` → `OPENCODE_API_KEY` environment variable →
selected local OpenCode account (read-only; the active account when
`openCodeAccountId` is empty) → anonymous `public`. Account reuse is enabled by
default; set `useOpenCodeAccount: false` in the plugin config to skip it. There
is no plugin login flow, the plugin never writes the OpenCode credential
database, and it never switches to a paid model automatically. A credential
changes authentication and quota, not the model list; it does not guarantee
access to an unavailable model.

The local-account fallback reads the selected `opencode` OAuth credential, or
the active one in **Auto** mode, from OpenCode's `opencode.db` read-only and only
while it is unexpired; a missing, expired, or unreadable explicit selection
falls back to anonymous `public` (not another local account). Account requests
use the same free-tier request shaping as anonymous access, plus OpenCode's
required system-prompt phrase. The one exception to that explicit-selection
rule is a real 429 while using a local OpenCode account with
`autoSwitchAccount` enabled: the plugin may switch to another healthy local
account, persist that choice in `openCodeAccountId`, and retry the request.

Zen serves only paid models to clients other than OpenCode, and bills them to
the key's account ([Zen docs, "Endpoints"](https://opencode.ai/docs/zen)). A key
is the stable, paid alternative to the anonymous path, not a way to reach the
free models from outside OpenCode.

For Desktop, configure the key in your profile's `cordis.patch.yml` rather than
relying on a shell environment:

```yaml
- id: opencode-free
  name: dsh-opencode-free
  config:
    apiKey: <your Zen key>
    # useOpenCodeAccount: false  # optional: skip the local OpenCode account
    # autoSwitchAccount: false  # optional: keep session retry, skip account switching
```

Reload DSH after changing the configuration. Keep the key and configuration
private; never include them in issue reports.

## How it works

The implementation is based on the maintainer's analysis of the OpenCode CLI
source code and request verification. It registers the
`opencode-zen-free` provider through DSH's `PiAiAdapter` and uses pi-ai transports
to call `https://opencode.ai/inference/openai/v1` directly. Tool execution stays in DSH.

Anonymous requests carry OpenCode CLI identity headers, a time-encoded session
ID, streaming, and substantive `read` and `bash` tool declarations. The minimum
upstream admission rules are not fully verified and may change. See the
[protocol notes](docs/protocol-notes.md) for sources and evidence limits.

### What changes in model requests

These adaptations apply to anonymous requests and active local OpenCode account
requests; explicit API keys (`sk-...`) retain their original tools and prompts.

| Adaptation | Model-visible effect |
|---|---|
| Windows shell | DSH's `pwsh` is presented as `bash`; returned calls are restored to `pwsh`. Read/shell parameter names are mapped while preserving host constraints. |
| Missing tools | Admission-only `read`/`shell` declarations are added when absent. They grant no execution capability; calls to missing tools are rejected before host dispatch. Explicit caller tool choices are preserved. |
| Compaction | DSH 0.4.0-rc.1 sends its checkpoint request as a normal conversation request with tools and history. It gets the usual anonymous tool, identity and environment adaptations, and its checkpoint instruction is left unchanged. Older matching tool-less context-summary requests still receive the OpenCode-style summary system prompt. |
| Account prompt | Active local OpenCode account requests add the OpenCode system-prompt phrase once; anonymous and explicit-key requests do not. |

Tool guidance and admission declarations add tokens. DSH's checkpoint compaction
keeps the conversation prefix and tools and adds its summary instruction as a final
user turn; older tool-less summary requests replace system prompt tokens.
Tool/history rewriting is prefix-stable for the same tool set, but switching between
anonymous and keyed access changes that prefix. Compaction is a separate request.

## Security and limitations

- **Process-wide interception:** the plugin wraps `globalThis.fetch` and
  `node:http(s)` `request`/`get`, restricted to the HTTPS Zen inference origin
  and `/inference/openai/v1` path or descendants. Other plugins calling that endpoint
  in the same process also receive the identity headers.
- **Profile dependency:** a `webServer` service is required for detail-page
  routes. The built-in `headless` profile does not provide it.
- **Account usage requests:** the account panel reads local OpenCode OAuth
  metadata and tokens read-only on the host and sends the chosen account tokens
  only to `opencode.ai` Console/Go usage endpoints. Aggregated non-secret daily
  and 30-day results are cached for 5 minutes; no access/refresh token or raw
  upstream body is returned to the browser. Token renewal stays with OpenCode,
  and expired tokens are skipped. The saved-value estimate also reads Zen's
  public model list without account credentials; DeepSeek models use official
  rates embedded in the plugin. The **Check quota** button additionally sends
  one minimal inference request per usable account with that account's token to
  the inference endpoint, only when pressed. Each run also asks
  `opencode.ai/cdn-cgi/trace` once for the public egress IP without
  credentials. Only the verdict, allowlisted reason, HTTP status and, when
  available, that IP are kept and returned with the check, never a token or raw
  body.
- **Debug privacy:** `DSH_OPENCODE_FREE_DEBUG=1` enables diagnostics. Logs name
  the credential kind (`anonymous` or `key`) and never any part of it. Upstream
  refusals contribute only the status, gate marker and error code, not their
  text. Request and session identifiers still appear, so do not publish raw logs.
- **Verification scope:** compat run results are not stored in the repository:
  they depend on environment, versions, time and the shared anonymous quota. Run
  the [compat guide](docs/compat-run.md) yourself for current evidence. The
  headless run does not verify Web, Desktop, or compaction.

## Troubleshooting

| Symptom | Next step |
|---|---|
| Plugin does not load | Check the exact DSH version, required peers, target profile, and `webServer` service. |
| `403 FreeTierError … only be used from within OpenCode` | Upstream rejected admission. This alone does not identify an IP restriction, invalid key, or retired model. Reinstalling is not a gate fix. |
| Grey “not measured” rows | The check was inconclusive, not evidence that a model is gone. Read the banner before deciding whether to probe again. |
| HTTP `200` but no reply | HTTP success is not a completed response. Try another model; preserve the model ID and sanitized error for diagnosis. |
| Account section shows no quota data | Free-tier accounts do not expose a daily quota API; the note is expected. Go/budget meters appear only where Console reports them. |
| Account usage is unavailable | Check `opencode.ai` reachability and whether the local account token is expired; press **Refresh usage** after OpenCode renews it. |
| One conversation keeps returning 429 while **Check quota** says OK | A 429 on a local OpenCode account can be scoped to that conversation's Zen session. The plugin rotates the session and, if that still fails and `autoSwitchAccount` is not disabled, checks and switches to another usable local account. Restarting DSH only clears the in-process session map; it is not required for this recovery. |

Report bugs through [GitHub Issues](https://github.com/x5427876/dsh-opencode-free/issues)
with your plugin/DSH versions, OS, profile, and sanitized error. Never post keys,
raw logs, or conversation content.

## Development

Use the [documentation index](docs/README.md) to find task-specific guides.
Read the [engineering standards](docs/standards.md) and [known gaps](docs/standards-gap.md)
before contributing. Edit `src/`; `lib/` is generated.

```sh
pnpm install
pnpm run check  # local links, typecheck, build, offline tests, and pack
```

Default tests use fixtures and a temporary `DSH_HOME`; they do not access the
network or consume inference quota. Live checks are separate and require
explicit authorization:

- To verify the configured path with one message, see the
  [usage guide](docs/usage.md#verify-the-configured-path).
- For actual-host verification and exit-code meanings, see the [compat run guide](docs/compat-run.md).
- For release history and agent installation procedures, see [GitHub Releases](https://github.com/x5427876/dsh-opencode-free/releases)
  and [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE).
