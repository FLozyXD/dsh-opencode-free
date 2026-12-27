# Usage guide

**English** | [繁體中文](usage.zh-TW.md)

For installation and exact version requirements, start with the [README](../README.md).
This guide covers catalogue refresh, probes, cache recovery, and optional keys.

## Model catalogue and refresh

- Zen's official model list (`/inference/openai/v1/models`) is the only source of which
  models are free and of their context limits, output limits, input modalities,
  reasoning levels and endpoint channel ([ADR-0005](adr/0005-official-model-list-as-free-model-source.md)).
  A model is free when it is a chat model and every declared price is zero.
  The one exception is `deepseek-v4.1-flash-free`: its free backend rejects prompts
  above about 330,000 tokens, so its context window is overridden locally to
  330,000 tokens, and its output cap is raised locally to 128,000 tokens (the
  official catalogue lists 32,000).
  Listing requests do not consume inference quota.
- Refreshes are lazy: after 30 minutes the next catalogue read refreshes the
  list. It is not a promise of a background update at an exact time. The
  response has no ETag, so each refresh downloads the whole list (about 94 KB).
- A failed request, a non-2xx reply, an empty list, or a list where no entry has
  a readable price keeps the last good list. One chat model with a missing or
  non-numeric price is excluded, never assumed free, and counted on the detail page.
- The cache holds the last free entries and the probe results. Without a cache
  and without network the picker is empty until a refresh succeeds; the plugin
  has no built-in fallback list.
- A model the list stops offering as free is hidden, and its probe result is kept
  for when it returns.

## Model switches and probes

Use the plugin detail page to hide models you do not use. Hidden models are not
probed. Switches are plugin configuration, separate from the catalogue cache.

Reading the model list triggers one automatic probe round per local calendar
day. **Probe now** requests another round, with a minimum interval of 5 minutes.
**Probes send real inference requests and consume quota.** Models are checked
sequentially; channel fallback may require additional requests. Anonymous quota
is shared by callers behind the same egress IP.

| Result | Meaning and next step |
|---|---|
| Measured | The model answered in that round; latency is not a future availability guarantee. |
| Not measured | Admission refusal, quota, authentication, network, or another inconclusive condition. Read the banner; the model is not removed on this evidence. |
| Unavailable | An explicit model-level refusal after the implemented channels have been checked. The persisted `dead` verdict is not automatically probed again. |
| Absent from Zen's free list | Hidden while absent; it can reappear if Zen lists it as free again. This is distinct from a persisted `dead` verdict. |

Results survive restarts. A Zen key does not clear a persisted verdict or bring
back a model absent from the listing. See [ADR-0002](adr/0002-catalogue-source-of-truth.md)
for the decision rules.

## Reassess the whole catalogue

Use this only when you intentionally want to discard cached metadata and probe
history, for example after an upstream channel repair. It is not a fix for quota
exhaustion or an admission refusal.

1. Resolve the `DSH_HOME` used by the target DSH process. If nonempty, the cache
   is `<DSH_HOME>/dsh-opencode-free/catalog.json`; otherwise it is
   `~/.dsh/dsh-opencode-free/catalog.json` under that process's home directory.
   Desktop may use a different `DSH_HOME` from your shell.
2. Stop the target DSH instance yourself before changing its cache. An Agent
   must obtain explicit permission before stopping or restarting it.
3. Back up and remove **only `catalog.json`**. Keep profiles, credentials,
   unrelated plugin files, and the rest of `DSH_HOME` intact.
4. Start DSH again. The list is fetched again; the next probe round treats
   models as unprobed and consumes inference quota. Hidden-model preferences
   remain in plugin configuration.

Retain the backup if you need the old results. To restore it, stop DSH first and
put it back at the same path. Do not edit cache fields by hand while DSH runs.

## Optional Zen key

The plugin resolves credentials in this order:

1. Plugin `config.apiKey`.
2. `OPENCODE_API_KEY` in the DSH process environment.
3. The selected local OpenCode account (read-only), or the active account when
   the plugin's `openCodeAccountId` is empty (auto), when `useOpenCodeAccount`
   is enabled (the default).
4. Anonymous `public`.

Set `useOpenCodeAccount: false` in the plugin config to skip step 3. The account
fallback reads the `opencode` OAuth credentials from OpenCode's local
`opencode.db` read-only and only uses a credential while it is unexpired; the
plugin never writes that database or its tokens. Missing, expired, or
unreadable credentials fall back to anonymous `public`; an explicitly selected
account never falls back to a different local account. Signs-in, token renewals
and automatic (empty `openCodeAccountId`) account switches in OpenCode are
picked up automatically without editing credentials or restarting DSH. A real
429 while using a local OpenCode account is the one exception to "explicit
selection never falls back": with `autoSwitchAccount` enabled (the default),
the plugin may switch to another healthy local account and persist that
choice; see
[Automatic recovery from 429](#automatic-recovery-from-429).

Set `apiKey` in the target profile's `cordis.patch.yml`, particularly for Desktop:

```yaml
- id: opencode-free
  name: dsh-opencode-free
  config:
    apiKey: <your Zen key>
    # useOpenCodeAccount: false  # optional: skip the local OpenCode account
    # autoSwitchAccount: false  # optional: keep session retry, skip account switching
```

Alternatively, set `OPENCODE_API_KEY` in the environment that launches DSH.
Reload after changing plugin configuration; changing a shell variable does not
change an already-running DSH process. To return to anonymous access, remove both
key sources and either sign out of OpenCode or set `useOpenCodeAccount: false`.
No credential-store edits or plugin login flow are needed.

Keep the key and configuration private. Debug logs (`DSH_OPENCODE_FREE_DEBUG=1`)
name the credential kind, never its content, and report upstream refusals by
status, marker and error code only; they still carry request and session
identifiers, so do not publish them.

## Account picker, usage, and quota

With `webServer` available (the `web` and Desktop profiles), the plugin detail
page lists every local OpenCode OAuth account it finds in `opencode.db`
(read-only). Labels and IDs come from the credential metadata; tokens are never
sent to the browser. Choosing an account stores its credential ID in the
plugin's `openCodeAccountId` setting and changes only which local credential
this plugin uses. It does **not** switch accounts inside the OpenCode app and
does not write `opencode.db`. **Auto** (the empty value) follows OpenCode's
active account. If the selected row disappears or its token expires, the plugin
uses anonymous `public` (or a configured API key) instead of silently choosing
another account.

The same section shows per-account activity and quota:

- **Usage** comes from OpenCode Console's usage export API
  (`/console/api/v2/usage/export?range=30d`): requests, input, output, cache
  read/write and total tokens. Instead of the billed cost (`$0` on the free
  tier), each account shows the estimated value saved on zero-cost tokens.
  DeepSeek models use the [official DeepSeek API prices](https://api-docs.deepseek.com/quick_start/pricing/)
  effective for each usage row's UTC day (checked on 2026-12-28):
  `deepseek-v4.1-flash-free` and `deepseek-flash` use `deepseek-flash` rates,
  `deepseek-v4-pro-free` uses `deepseek-v4-pro`, and the retired
  `deepseek-v4-flash` name uses V4 Flash prices before 2026-09-10 04:00 UTC and
  V4.1 Flash prices after. DeepSeek has no separate cache-write rate, so written
  prompt tokens use the cache-miss input rate. The embedded schedule includes
  the V4 launch prices (2026-04-24), peak/off-peak pricing from 2026-08-16
  16:00 UTC, and the V4.1 Flash price cut from 2026-09-10 04:00 UTC. Peak hours
  are 01:00-04:00 and 06:00-10:00 UTC on weekdays other than Chinese public
  holidays; off-peak is half price. Because the export has UTC-day granularity
  only, each day's tokens are valued at the average of that day's hourly rates
  (7 peak hours on a working weekday; weekends and holidays are off-peak all
  day; a day that straddles a price change is averaged hour by hour). Other free
  models use the paid Zen list price for the same model from the public model
  list. Tokens of models without a reference price are excluded and counted in
  a note. DeepSeek prices are embedded in the plugin and still apply when the
  Zen list is temporarily unavailable. A totals card below the account list sums
  usage, savings and unpriced tokens across all accounts for today and the last
  30 days. Totals are aggregated by the plugin for the last 30 days and
  separately for today. **Today** means the
  current UTC day (it starts at 00:00 UTC, about 03:00 Moscow time); the API
  does not expose an exact free-tier quota reset, so treat that boundary as
  approximate. Today's rows come from the same export with no extra request.
- **Quota** meters appear only when the upstream Console reports a budget policy
  or a Go usage meter for that account (rolling, weekly, monthly percent and
  reset time). The free tier does not expose a daily free-message quota API, so
  free accounts show a "no quota data" note rather than an invented limit.
- The host caches results for 5 minutes and the **Refresh usage** button asks it
  to fetch again. Reading usage makes outbound requests to `opencode.ai` with
  that account's local token; expired credentials are skipped. Console API
  failures show an allowlisted reason and HTTP status (unauthorized, forbidden,
  rate-limited, network, timeout, invalid, expired, unusable), never a token or
  raw upstream body. Reading the panel does not consume inference quota.

**Check quota** answers the question the Console APIs cannot: which local
accounts can still make inference requests. When you press it, the host sends
exactly one minimal inference request per usable account — the same shaped
request the plugin uses for account inference, capped at 16 output tokens, with
no channel fallback and no retry — and labels each account:

- **Quota OK** — the account got a non-error answer. An admitted 2xx with no
  visible text still counts, because a reasoning model may spend the whole
  output ceiling on thinking.
- **Quota exhausted** — the upstream returned a 429 or its quota marker. The API
  does not separate quota exhaustion from a short rate limit, so a 429 is
  reported as quota.
- **Check failed** — with an allowlisted reason (expired, unusable,
  unauthorized, forbidden, network, timeout, model, http) and HTTP status when
  one exists.

Expired and unusable accounts are reported locally and send nothing. Checking
spends inference quota only when the button is pressed; opening the panel or
refreshing usage never does. Results stay in memory with a check time and, when
available, the egress IP; they ride along with later usage refreshes, and are
dropped when the account leaves the local database. Checks run in parallel; a
second click while a check is still running shares the same run. The check uses
the first visible model in the effective catalogue (falling back to the first
effective model when every one is hidden), so a model routing refusal is
reported as `model`, not as a quota verdict.

Checks use a disposable session of their own, not the running conversation's
session. An **OK** verdict therefore does not promise that one particular
conversation will avoid a 429; the automatic recovery described below handles
that case.

Each run with at least one usable account asks
`https://opencode.ai/cdn-cgi/trace` once for the public egress IP seen on the
path to `opencode.ai`. That request carries no account credentials and is not
an inference request. The address is shown as `IP <address>` on accounts that
actually sent a check; expired and unusable accounts show none. The lookup is
best effort: if it fails or returns no valid address, the IP is omitted and the
quota verdict is unchanged. After switching a VPN or proxy, press the check
again; old results keep the IP they were checked from.

Account selection, usage values and quota values are plugin configuration and
cache only; no credentials are written to the panel or logs.

### Automatic recovery from 429

The free tier returns HTTP 429 for several conditions and exposes no quota API:
it can mean exhausted quota, a short rate limit, or an admission refusal. One
case is narrower: a single DSH conversation can keep receiving 429 while the
panel's **Check quota** reports the same account as OK, and restarting DSH
clears it. The plugin keeps one Zen `ses_` id per DSH conversation for the life
of the process, while the panel check uses a different session. That is
consistent with per-session quota or sticky-backend state, but it is an
inference, not an upstream-documented contract.

The main request path applies this recovery only to a local OpenCode account
credential (`st_...`) that is present in the local account database. Anonymous
`public` requests and explicit API keys, including an `st_...` value that is
not in that database, pass through unchanged: the shared anonymous bucket is
not spent on retries.

1. On 429, retry the same request once with the same credential on a fresh
   `ses_`. All session headers and the Responses cache key move together. The
   same-account rotation is limited to once per minute per DSH session, so
   host retries do not mint a new identity for every attempt.
2. If that retry is also 429 and `autoSwitchAccount` is enabled, check the
   other usable local OpenCode accounts in parallel, one minimal request each
   on disposable sessions. Accounts that recently failed for this DSH session
   are skipped.
3. Switch this plugin's selection to the first healthy account, rotate the
   session again, and retry the original request once. The switch is written to
   `openCodeAccountId` through DSH's settings service (the same setting the
   account panel writes); if the settings service is unavailable, an in-memory
   selection is used until the configured value changes. **Auto** therefore
   becomes an explicit selection when a switch happens.
4. If no candidate is healthy, return the last 429; the request still fails
   visibly.

`autoSwitchAccount` is enabled by default. Set it to `false` to keep the
same-account session retry and skip account checks and switching.
`useOpenCodeAccount: false` disables this local-account recovery entirely.
Anonymous `public` requests and explicit API keys are never rotated, retried or
switched. The feature does not govern the manual **Check quota** button or show
its automatic checks in the panel. Each automatic account check spends a small
amount of inference quota (one minimal request per candidate), and a
same-account session retry repeats the original request once.

A 429 does not prove which condition upstream applied, so these retries are
best effort. Each request has at most one same-account retry and one retry
after switching accounts; if all fail, the last 429 is returned. A fresh
session can lose prompt-cache affinity and may trigger the existing
encrypted-reasoning fallback, so a retry can send more input tokens than the
failed attempt. The behavior is covered by offline tests; it has not been
proven against live upstream session internals here.

### Anonymous request shape

The free tier checks the request content beyond the headers (see [what the free tier checks](free-tier-gate.md) and the [protocol notes](protocol-notes.md)),
so anonymous and local-account requests match the official CLI in three places: under Node the plugin offers the CLI's
TLS cipher list; it adds a generic `<env>` block to the system prompt, which carries no host path;
and it declares the host's `subagent_fork` and `working_directory` tools as `agent_fork` and
`cwd_tool`, restoring the original names on returned calls. Bun already offers the CLI's cipher list.
If Zen ever rejects the cipher list, set `DSH_OPENCODE_FREE_TLS_CIPHERS=default`
in the environment that launches DSH to keep the runtime's own list. Local-account
requests also add OpenCode's required system-prompt phrase once. Explicit API-key
requests (`sk-...`) are not rewritten.

### Verify the configured path

A configuration check proves only that the setting is present, not that the key
works. If you explicitly want a quota-consuming live check:

1. Load the configuration in the target DSH profile.
2. Select one model under **OpenCode Zen Free** and send one short message.
3. Confirm a nonempty reply. Record only versions, profile, model ID, and the
   sanitized outcome. If it fails, an upstream error alone does not prove the
   key is invalid; do not automatically reinstall or retry.

When checking the environment-key path, make sure a config key is not overriding
it. Do not enable raw debug logging to inspect credentials. A reply checks that
model and request path only, not tool use or every free model. Broader actual-host
verification is documented in the [compat run guide](compat-run.md); it can
consume quota across the whole catalogue and needs separate authorization.

## Further reading

- [Protocol analysis and evidence boundaries](protocol-notes.md)
- [Actual-host compatibility verification](compat-run.md)
- [Agent installation and safety procedures](../AGENTS.md)
