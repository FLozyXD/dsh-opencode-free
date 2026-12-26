/**
 * DSH host plugin: registers the `opencode-zen-free` provider route on
 * `ctx.llm` via DSH's generic `PiAiAdapter`.
 *
 * Mirrors `pi-opencode-direct` (same Zen identity, same optional-key
 * priority, same encrypted-content retry, same compaction-prompt swap) but
 * expressed as a DSH bundle for `0.3.0-rc.4`: no OpenCode install, no
 * separate server, native pi-ai transports, tools execute through DSH.
 */
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import type { PiAiAdapterOptions } from "@deepseek-ai/dsh-llm-pi-ai";
import z from "@deepseek-ai/schemastery";
import { createModels } from "@earendil-works/pi-ai";
import type {
  Api,
  AuthContext,
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  Model,
  Provider,
} from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { Buffer } from "node:buffer";
import { cachePath, createCatalog } from "./catalog.js";
import type { Catalog, FetchLike, FetchLikeResponse } from "./catalog.js";
import {
  ACCOUNT_FAILOVER,
  PROVIDER_ID,
  ZEN_API_KEY_ENV,
  builtinFreeModels,
  builtinKnownApis,
  catalogTemplate,
  checkAccountAccess,
  patchCompatDirectTransport,
  patchGlobalFetchForZen,
  patchNodeHttpForZen,
  probeModel,
  zenProvider,
} from "./zen-provider.js";
import type { AccountAccessCheck, AccountFailoverHook, ProbeStreamer } from "./zen-provider.js";
import { needsOpenCodeCiphers, zenHttpsFetch } from "./zen-tls.js";
import { isOpenCodeAccountUsable, readOpenCodeAccountRecords } from "./opencode-account.js";
import { createAccountFailover } from "./account-failover.js";
import { createOpenCodeAccountService } from "./opencode-account-usage.js";
import type { OpenCodeAccountService, OpenCodeSnapshotOptions } from "./opencode-account-usage.js";
import { createPriceBook } from "./zen-pricing.js";

export {
  BASE_URL,
  OPENCODE_CLIENT,
  OPENCODE_PROJECT,
  OPENCODE_SUMMARIZATION_PROMPT,
  OPENCODE_USER_AGENT,
  PROVIDER_ID,
  STATIC_ZEN_HEADERS,
  ZEN_API_KEY_ENV,
  ZEN_FAILURE_GUIDANCE,
  ZEN_TRANSPORT_GUIDANCE,
  builtinFreeModels,
  builtinKnownApis,
  catalogTemplate,
  classifyZenFailure,
  createTransportRecorder,
  describeTransportCause,
  fetchZenModelIds,
  freeModels,
  isEncryptedContentError,
  isModelUnavailableFailure,
  mapTransportErrorToGuidance,
  probeModel,
  requestHeader,
  resolveZenApiKey,
  sessionHeader,
  stripStaleReasoning,
  swapCompactionPrompt,
  zenProvider,
} from "./zen-provider.js";
export type { ProbeDeps, ProbeOutcome, ProbeStreamer } from "./zen-provider.js";

export const name = "opencode-free";
// `webServer` backs the two read/refresh routes the detail-page panel reads;
// the panel is useless without them, and the routes are inert without it.
export const inject: readonly string[] = ["llm", "webServer"];

/** Panel routes. The prefix is package-scoped, so it cannot collide. */
const CATALOG_ROUTE = "/dsh-opencode-free/api/catalog";
const REFRESH_ROUTE = "/dsh-opencode-free/api/refresh";
const PROBE_ROUTE = "/dsh-opencode-free/api/probe";
const ACCOUNTS_ROUTE = "/dsh-opencode-free/api/accounts";
const ACCOUNT_CHECK_ROUTE = "/dsh-opencode-free/api/account-check";
const SETTINGS_ROUTE = "/dsh-opencode-free/api/settings";

/** The profile entry this plugin owns; also the configForms row id. */
const SETTINGS_NAMESPACE = "opencode-free";

/** Plugin configuration: the optional Zen key and automatic local-account fallback. */
export interface Config {
  readonly apiKey?: string | undefined;
  /** Use the active local OpenCode OAuth account when no key is configured. Defaults to true. */
  readonly useOpenCodeAccount?: boolean | undefined;
  /**
   * On a 429 from a local OpenCode account, retry the same account on a fresh
   * session and, if it still fails, check and switch to another usable local
   * OpenCode account. Defaults to true. Explicit API keys and anonymous
   * requests are never switched or retried.
   */
  readonly autoSwitchAccount?: boolean | undefined;
  /**
   * Local OpenCode credential id picked in the detail-page card. Empty means
   * the account OpenCode marks active. Stored in this plugin's own volatile
   * row (never in OpenCode's database).
   */
  readonly openCodeAccountId?:
    | string
    | { readonly get: () => string | undefined }
    | undefined;
  // Volatile: DSH only serves configForms rows (and accepts live writes) for
  // volatile fields. Without this flag the detail-page card has no scope and
  // renders nothing. Cordis delivers a live Volatile ref at runtime; the
  // plain-array shape below covers tests and non-volatile hosts.
  readonly hiddenModels?:
    readonly string[] | { readonly get: () => readonly string[] | undefined } | undefined;
}

export const Config = z.object({
  apiKey: z.string(),
  useOpenCodeAccount: z.boolean().default(true),
  autoSwitchAccount: z.boolean().default(true),
  openCodeAccountId: z.string().default("").volatile(),
  hiddenModels: z.array(z.string()).default([]).volatile(),
});

const PI_AI_AUTH_CONTEXT: AuthContext = Object.freeze({
  async env(name: string): Promise<string | undefined> {
    return process.env[name];
  },
  async fileExists(path: string): Promise<boolean> {
    const expanded =
      path === "~" || path.startsWith("~/") ? resolvePath(homedir(), path.slice(1).replace(/^\//, "")) : path;
    try {
      await access(expanded);
      return true;
    } catch {
      return false;
    }
  },
});

/**
 * v1 carries no persisted login in DSH: each request resolves the key from
 * plugin config, the environment, or (read-only) OpenCode's local credential
 * database. The store below only satisfies the `PiAiAdapter` seam (which
 * requires an explicit store so a collection rebuild never forgets who is
 * signed in); it holds nothing.
 */
class EphemeralCredentialStore {
  async read(): Promise<Credential | undefined> {
    return undefined;
  }
  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    return [];
  }
  async modify(
    _providerId: string,
    update: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    return update(undefined);
  }
  async delete(_providerId: string, options?: AuthOperationOptions): Promise<void> {
    options?.signal?.throwIfAborted();
  }
}

// Minimal structural view of the DSH host context this plugin consumes.
interface HostContext {
  readonly llm: {
    readonly registerAdapter: (providers: readonly string[], adapter: unknown) => unknown;
  };
  readonly get: (key: string) => unknown;
  readonly inject: (requires: readonly string[], apply: (child: never) => void) => void;
  readonly effect: (fn: () => (() => void) | void, label?: string) => unknown;
  readonly [key: string]: unknown;
}

/** The subset of `webServer.register` this plugin uses (gitbash-shell's shape). */
interface WebServerContext {
  readonly webServer: {
    readonly register: (options: { kind: "prefix"; path: string; handler: RouteHandler }) => () => void;
  };
  readonly effect: (fn: () => (() => void) | void, label?: string) => unknown;
}

type RouteRequest = { readonly method?: string; readonly headers?: Record<string, string | undefined> };
type RouteResponse = {
  writeHead: (code: number, headers: Record<string, string | number>) => void;
  end: (body: string) => void;
};
type RouteHandler = (req: RouteRequest, res: RouteResponse) => void | Promise<void>;

function sendJson(res: RouteResponse, code: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    // Never cached: the panel repaints from a snapshot that changes underneath it.
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

/**
 * The catalogue payload the panel reads. Names, booleans and one level id per
 * model — never a config value, and never the full model records (which carry
 * request-shaping internals the browser has no use for).
 *
 * One shape for all three routes: the probe route repaints from what it returns,
 * so a panel that got a differently-shaped body would have to re-read anyway.
 * There is no list of unavailable models — a dead model is simply absent from
 * both `visible` and `models`, so there is nothing for the panel to reconcile.
 */
function catalogPayload(catalog: Catalog): Record<string, unknown> {
  const snapshot = catalog.current();
  return {
    visible: [...snapshot.visible],
    models: snapshot.capabilities.map((card) => ({ ...card })),
    source: snapshot.source,
    updatedAt: snapshot.updatedAt,
    // Usually 0. Non-zero means some conversational entries in Zen's list had
    // a cost this plugin could not read, so the panel can say the list may be
    // short rather than leave the user wondering. A diagnostic; those entries
    // are excluded, never assumed free.
    unclassified: snapshot.unclassified,
    refreshing: snapshot.refreshing,
    // Present only once a round has run; the panel treats absence as
    // "never probed" rather than as a fault.
    ...(snapshot.probedAt === undefined ? {} : { probedAt: snapshot.probedAt }),
    ...(snapshot.probeInconclusive === undefined ? {} : { probeInconclusive: snapshot.probeInconclusive }),
  };
}

/**
 * The plugin's own read/write face for the two volatile settings the detail
 * card edits. The remote `settings/describe` and `settings/mutate` RPCs are
 * privileged and dsh-relay refuses them for address-granted sessions, so the
 * card cannot write through configForms there. This route runs inside the host
 * process and calls the same settings service locally, which keeps the write
 * path authenticated by the relay but no longer gated by the relay's RPC
 * privilege fence.
 */
type SettingsPathOp = {
  readonly op: "set";
  readonly path: readonly string[];
  readonly value: unknown;
};

interface SettingsService {
  describe(options?: { readonly redactSecrets?: boolean }): readonly {
    readonly ns: string;
    readonly value?: unknown;
  }[];
  mutate(namespace: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void>;
}

interface SettingsPatch {
  readonly hiddenModels?: readonly string[];
  readonly openCodeAccountId?: string;
}

const MAX_SETTINGS_BODY_BYTES = 16 * 1024;

function cleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const text = entry.trim();
    if (text === "" || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function settingsServiceOf(ctx: HostContext): SettingsService | undefined {
  const candidate = ctx.get("settings");
  if (candidate === null || typeof candidate !== "object") return undefined;
  const service = candidate as Partial<SettingsService>;
  return typeof service.describe === "function" && typeof service.mutate === "function"
    ? service as SettingsService
    : undefined;
}

function settingsPayload(settings: SettingsService | undefined): Record<string, unknown> {
  const unavailable = { available: false, hiddenModels: [], openCodeAccountId: "" };
  if (settings === undefined) return unavailable;
  let row: { readonly ns: string; readonly value?: unknown } | undefined;
  try {
    // `redactSecrets` keeps a configured API key out of this answer; the card
    // only needs the two volatile display/selection fields.
    row = settings.describe({ redactSecrets: true }).find((candidate) => candidate.ns === SETTINGS_NAMESPACE);
  } catch {
    return unavailable;
  }
  if (row === undefined) return unavailable;
  const value = row.value !== null && typeof row.value === "object"
    ? row.value as Record<string, unknown>
    : {};
  return {
    available: true,
    hiddenModels: cleanStringList(value.hiddenModels),
    openCodeAccountId: typeof value.openCodeAccountId === "string" ? value.openCodeAccountId.trim() : "",
  };
}

function settingsPatchOf(body: unknown): SettingsPatch | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const patch: { hiddenModels?: string[]; openCodeAccountId?: string } = {};
  let fields = 0;
  if (Object.prototype.hasOwnProperty.call(record, "hiddenModels")) {
    if (!Array.isArray(record.hiddenModels)) return null;
    patch.hiddenModels = cleanStringList(record.hiddenModels);
    fields += 1;
  }
  if (Object.prototype.hasOwnProperty.call(record, "openCodeAccountId")) {
    if (typeof record.openCodeAccountId !== "string") return null;
    patch.openCodeAccountId = record.openCodeAccountId.trim();
    fields += 1;
  }
  return fields === 0 ? null : patch;
}

async function readSettingsBody(req: RouteRequest): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as unknown as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > MAX_SETTINGS_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Same-origin fence for every route that mutates state or spends quota
 * (mirrors dsh-gitbash-shell's `fenceToolRequest`).
 *
 * A normal browser POST must carry an Origin/Referer matching Host, so a
 * third-party page cannot drive the route. DSH Desktop is an additional
 * trusted caller: its main window is served from `dsh-app://app/`, and the
 * Electron main process validates that origin before forwarding the request
 * to the loopback host. The forwarder then strips `Origin` (and
 * `Sec-Fetch-Site`), so the host sees a loopback Host with either no origin
 * pair or the shell origin in `Referer`. Accepting that shape is what lets
 * the account panel's button work in Desktop without weakening the browser
 * fence.
 */
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "0.0.0.0"]);

function isDesktopAppOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "dsh-app:" && url.host === "app";
  } catch {
    return false;
  }
}

function sameOrigin(req: RouteRequest): boolean {
  const headers = req.headers ?? {};
  const host = headers.host ?? "";
  if (host === "") return false;
  // The Host header must name THIS machine. Comparing Origin against Host only
  // proves the two agree with each other, and under DNS rebinding an attacker
  // page at evil.com resolves to 127.0.0.1 — so both headers read evil.com and
  // the check passes, letting a third-party page drive POST /probe and spend the
  // shared anonymous bucket. CSRF is still covered (a browser will not forge
  // Origin cross-origin); this closes the rebinding shape on top of it
  //.
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  if (!LOCAL_HOSTS.has(name.toLowerCase())) return false;
  const origin = (headers.origin ?? "").trim();
  if (origin === "") {
    const referer = (headers.referer ?? "").trim();
    // No browser provenance at all: the Desktop forwarder stripped both, or a
    // local non-browser client called the loopback route directly.
    if (referer === "" || isDesktopAppOrigin(referer)) return true;
    try {
      return new URL(referer).host === host;
    } catch {
      return false;
    }
  }
  if (isDesktopAppOrigin(origin)) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function liveConfigString(raw: unknown): string {
  const getter =
    typeof raw === "object" && raw !== null && "get" in raw
      ? (raw as { readonly get?: unknown }).get
      : undefined;
  const value: unknown = typeof getter === "function" ? (getter as () => unknown)() : raw;
  return typeof value === "string" ? value.trim() : "";
}

interface AccountRouteState {
  readonly selectedAccountId: string;
  readonly useOpenCodeAccount: boolean;
  readonly apiKeyActive: boolean;
}

function registerAccountRoutes(
  ctx: HostContext,
  service: OpenCodeAccountService,
  stateOf: () => AccountRouteState,
): void {
  try {
    ctx.inject(["webServer"], (child: never) => {
      const wctx = child as unknown as WebServerContext;
      try {
        const accountsHandler: RouteHandler = (req, res) => {
          const method = (req.method ?? "GET").toUpperCase();
          if (method !== "GET" && method !== "POST") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          if (method === "POST" && !sameOrigin(req)) {
            sendJson(res, 403, { error: "forbidden", reason: "cross-origin" });
            return;
          }
          const state = stateOf();
          const options: OpenCodeSnapshotOptions = {
            force: method === "POST",
            selectedAccountId: state.selectedAccountId,
            useOpenCodeAccount: state.useOpenCodeAccount,
            apiKeyActive: state.apiKeyActive,
          };
          service
            .snapshot(options)
            .then((snapshot) => sendJson(res, 200, snapshot))
            .catch(() => sendJson(res, 500, { error: "account snapshot failed" }));
        };
        const checkHandler: RouteHandler = (req, res) => {
          if ((req.method ?? "GET").toUpperCase() !== "POST") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          if (!sameOrigin(req)) {
            sendJson(res, 403, { error: "forbidden", reason: "cross-origin" });
            return;
          }
          const state = stateOf();
          service
            .checkQuota({
              selectedAccountId: state.selectedAccountId,
              useOpenCodeAccount: state.useOpenCodeAccount,
              apiKeyActive: state.apiKeyActive,
            })
            .then((snapshot) => sendJson(res, 200, snapshot))
            .catch(() => sendJson(res, 500, { error: "account check failed" }));
        };
        const disposers = [
          wctx.webServer.register({
            kind: "prefix",
            path: ACCOUNTS_ROUTE,
            handler: accountsHandler,
          }),
          wctx.webServer.register({
            kind: "prefix",
            path: ACCOUNT_CHECK_ROUTE,
            handler: checkHandler,
          }),
        ];
        wctx.effect(
          () => () => {
            for (const dispose of disposers) {
              try {
                dispose();
              } catch {
                // Best effort: another instance already released the route.
              }
            }
          },
          "opencode-free: account routes",
        );
      } catch (error) {
        console.warn(`opencode-free: account routes failed: ${(error as Error)?.message ?? error}`);
      }
    });
  } catch (error) {
    console.warn(`opencode-free: webServer wiring failed: ${(error as Error)?.message ?? error}`);
  }
}

function registerCatalogRoutes(ctx: HostContext, catalog: Catalog): void {
  try {
    ctx.inject(["webServer"], (child: never) => {
      const wctx = child as unknown as WebServerContext;
      try {
        const readHandler: RouteHandler = (req, res) => {
          if ((req.method ?? "GET").toUpperCase() !== "GET") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          sendJson(res, 200, catalogPayload(catalog));
        };
        const refreshHandler: RouteHandler = (req, res) => {
          if ((req.method ?? "GET").toUpperCase() !== "POST") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          if (!sameOrigin(req)) {
            sendJson(res, 403, { error: "forbidden", reason: "cross-origin" });
            return;
          }
          // Awaited so the panel repaints from the answer instead of
          // re-reading a list the sync may not have reached yet.
          catalog
            .forceRefresh()
            .catch(() => undefined)
            .then(() => sendJson(res, 200, catalogPayload(catalog)));
        };
        // `runProbes`, not `forceProbes`: the button is the user's explicit
        // "ask upstream now", so the daily gate must not swallow it. (The
        // automatic daily round is the lazy trigger in apply() instead.)
        //
        // One path, two methods. POST STARTS a round and answers at once, with
        // `running: true` — it no longer waits for the round to finish, because
        // nothing needs it to. GET answers the live progress; the panel polls it
        // until `running` goes false and then re-reads the catalogue for the
        // settled snapshot. GET is read-only like the catalogue read, so it
        // carries no origin fence; POST keeps the write route's.
        const probeHandler: RouteHandler = (req, res) => {
          const method = (req.method ?? "GET").toUpperCase();
          if (method === "GET") {
            sendJson(res, 200, catalog.probeProgress());
            return;
          }
          if (method !== "POST") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          if (!sameOrigin(req)) {
            sendJson(res, 403, { error: "forbidden", reason: "cross-origin" });
            return;
          }
          // Answer IMMEDIATELY, then let the panel follow the round by polling
          // GET. This used to await the whole round, which made a click on
          // "Probe now" a request that could stay open for minutes — a round is
          // one request per model, and a model that hangs holds it for the full
          // 15s each. Nothing was gained by blocking: the progress endpoint
          // already reports `running`/`done`/`total` live, and the panel already
          // re-paints from what the catalogue endpoint says.
          //
          // It also removes a failure mode we could not check for: if the host's
          // web server enforces a request timeout, a multi-minute POST would
          // fail rather than merely be slow, and the user would be told the
          // probe request failed when the round was in fact running fine.
          //
          // 202 says "accepted, not finished". Deliberately NOT echoing the
          // progress reading: a round sets `running` only after it has asked Zen
          // what it serves, so a reading taken here is the PRE-round one, and a
          // panel that adopted it would conclude the round had already finished
          // and stop following it. The progress endpoint is the single owner of
          // round lifecycle; the POST's only job is to say it started.
          //
          // Failures are swallowed, as before: the round is designed to conclude
          // nothing without that being an error (D5), and it must never reject
          // into a 5xx or an unhandled rejection now that nothing awaits it.
          void catalog.forceProbes().catch(() => undefined);
          sendJson(res, 202, catalogPayload(catalog));
        };
        const disposers = [
          wctx.webServer.register({ kind: "prefix", path: CATALOG_ROUTE, handler: readHandler }),
          wctx.webServer.register({ kind: "prefix", path: REFRESH_ROUTE, handler: refreshHandler }),
          wctx.webServer.register({ kind: "prefix", path: PROBE_ROUTE, handler: probeHandler }),
        ];
        wctx.effect(
          () => () => {
            for (const dispose of disposers) {
              try {
                dispose();
              } catch {
                // Best effort: another instance already released the route.
              }
            }
          },
          "opencode-free: catalogue routes",
        );
      } catch (error) {
        // A missing route degrades the panel only; the provider still works.
        console.warn(`opencode-free: catalogue routes failed: ${(error as Error)?.message ?? error}`);
      }
    });
  } catch (error) {
    console.warn(`opencode-free: webServer wiring failed: ${(error as Error)?.message ?? error}`);
  }
}

/**
 * Register the card's local settings read/write route.
 *
 * It is deliberately separate from the catalogue routes: those never expose a
 * config value, while this one exposes exactly the two volatile fields the card
 * edits and accepts writes for those same fields. Both are namespaced by the
 * plugin's own profile entry, so a relay session cannot use it to reach any
 * other plugin's configuration.
 */
function registerSettingsRoutes(ctx: HostContext): void {
  try {
    ctx.inject(["webServer"], (child: never) => {
      const wctx = child as unknown as WebServerContext;
      try {
        const handler: RouteHandler = async (req, res) => {
          const method = (req.method ?? "GET").toUpperCase();
          if (method === "GET") {
            sendJson(res, 200, settingsPayload(settingsServiceOf(ctx)));
            return;
          }
          if (method !== "POST") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          if (!sameOrigin(req)) {
            sendJson(res, 403, { error: "forbidden", reason: "cross-origin" });
            return;
          }
          const patch = settingsPatchOf(await readSettingsBody(req));
          if (patch === null) {
            sendJson(res, 400, { error: "bad-request" });
            return;
          }
          const settings = settingsServiceOf(ctx);
          if (settings === undefined) {
            sendJson(res, 503, { error: "settings-unavailable" });
            return;
          }
          const ops: SettingsPathOp[] = [];
          if (patch.hiddenModels !== undefined) {
            ops.push({ op: "set", path: ["hiddenModels"], value: [...patch.hiddenModels] });
          }
          if (patch.openCodeAccountId !== undefined) {
            ops.push({ op: "set", path: ["openCodeAccountId"], value: patch.openCodeAccountId });
          }
          try {
            await settings.mutate(SETTINGS_NAMESPACE, ops);
          } catch {
            sendJson(res, 409, { error: "settings-write-failed" });
            return;
          }
          sendJson(res, 200, settingsPayload(settings));
        };
        const disposers = [
          wctx.webServer.register({ kind: "prefix", path: SETTINGS_ROUTE, handler }),
        ];
        wctx.effect(
          () => () => {
            for (const dispose of disposers) {
              try {
                dispose();
              } catch {
                // Best effort: another instance already released the route.
              }
            }
          },
          "opencode-free: settings route",
        );
      } catch (error) {
        console.warn(`opencode-free: settings route failed: ${(error as Error)?.message ?? error}`);
      }
    });
  } catch (error) {
    console.warn(`opencode-free: settings route wiring failed: ${(error as Error)?.message ?? error}`);
  }
}

export function apply(ctx: HostContext, config?: Config): void {
  const configuredKey = config?.apiKey?.trim() || undefined;
  const useOpenCodeAccount = config?.useOpenCodeAccount !== false;
  const autoSwitchAccount = config?.autoSwitchAccount !== false;
  // Priority: explicit plugin key -> OPENCODE_API_KEY -> selected OpenCode
  // account OAuth token (or the active one when no account was picked) ->
  // anonymous `public`. The account list and token are read fresh from
  // OpenCode's local database (read-only), so signing in or switching accounts
  // in OpenCode is picked up without restarting DSH.
  const rawAccountId: unknown = config?.openCodeAccountId;
  const configuredAccountId = (): string => liveConfigString(rawAccountId);
  // In-memory selection used when the settings service cannot persist an
  // automatic switch (or has not updated the live config yet). It is dropped
  // as soon as the configured value changes, so manual picks always win.
  let runtimeSelection: { readonly id: string; readonly base: string } | undefined;
  const currentSelection = (): string => {
    const configured = configuredAccountId();
    if (runtimeSelection !== undefined) {
      if (runtimeSelection.base === configured) return runtimeSelection.id;
      runtimeSelection = undefined;
    }
    return configured;
  };
  const selectedAccount = (): { readonly id: string; readonly access: string } | undefined => {
    if (!useOpenCodeAccount) return undefined;
    const selection = currentSelection();
    const records = readOpenCodeAccountRecords();
    const account =
      selection === ""
        ? records.find((record) => record.active)
        : records.find((record) => record.id === selection);
    if (account === undefined || !isOpenCodeAccountUsable(account)) return undefined;
    return { id: account.id, access: account.access };
  };
  const switchAccount = async (accountId: string, expectedSelection: string): Promise<boolean> => {
    if (configuredAccountId() !== expectedSelection) return false;
    const settings = settingsServiceOf(ctx);
    if (settings !== undefined) {
      try {
        // Same volatile row and operation the account card's POST uses; DSH
        // feeds the change back into liveConfigString without a restart.
        await settings.mutate(SETTINGS_NAMESPACE, [
          { op: "set", path: ["openCodeAccountId"], value: accountId },
        ]);
      } catch {
        // Fall through to the in-memory selection below.
      }
    }
    if (configuredAccountId() === accountId) {
      runtimeSelection = undefined;
      return true;
    }
    if (configuredAccountId() !== expectedSelection) return false;
    runtimeSelection = { id: accountId, base: expectedSelection };
    return true;
  };
  const hasApiKey = (): boolean => configuredKey !== undefined || (process.env[ZEN_API_KEY_ENV]?.trim() ?? "") !== "";
  const getConfigKey = (): string | undefined =>
    configuredKey ||
    process.env[ZEN_API_KEY_ENV]?.trim() ||
    selectedAccount()?.access ||
    undefined;

  // Zen's own model list owns WHICH free models exist; the probe says which of
  // them actually answer. Built eagerly so the provider, the picker and the panel share one instance:
  // nobody here keeps a second copy of the list.
  const template = catalogTemplate();
  // The probe is the one thing that needs the provider, and the provider needs
  // the catalogue, so the two are wired by handing `createCatalog` a closure
  // that reads `provider` at call time. There is still exactly one owner of the
  // verdicts (the catalogue) and one owner of transport (the provider): the
  // provider is asked for a conclusion, it never remembers one.
  // hiddenModels arrives as a live Volatile ref under DSH (see Config docs
  // above); unwrap tolerantly so plain arrays keep working in tests.
  //
  // Read LIVE, every time. A one-shot Set goes stale the moment a toggle
  // changes, and then two answers to "is this model shown" disagree — the
  // picker filters by the snapshot, the probe round by the disk — which is how
  // a probe ends up measuring a model the user cannot see, or misses one they
  // can. One reader, consulted by both.
  const rawHidden: unknown = config?.hiddenModels;
  const hiddenGet =
    typeof rawHidden === "object" && rawHidden !== null && "get" in rawHidden
      ? (rawHidden as { readonly get?: unknown }).get
      : undefined;
  const isHidden = (id: string): boolean => {
    const live: unknown = typeof hiddenGet === "function" ? (hiddenGet as () => unknown)() : rawHidden;
    const list: readonly string[] = Array.isArray(live) ? (live as readonly string[]) : [];
    return list.some((entry) => String(entry).trim() === id);
  };

  let provider: Provider = undefined as unknown as Provider;
  const catalog = createCatalog({
    template: template ?? builtinFreeModels()[0]!,
    knownApis: builtinKnownApis(),
    cachePath: cachePath(),
    // A round spends the shared anonymous bucket, so it only asks about the
    // models the user has switched ON: probing a model they hid is quota spent
    // on an answer they will never read, and it crowds out the ones they will.
    hidden: isHidden,
    fetchImpl: ((url, init) =>
      fetch(url, init as RequestInit) as unknown as Promise<FetchLikeResponse>) as FetchLike,
    now: Date.now,
    // Never rejects: `probeModel` converts every failure mode, including a
    // thrown transport error, into a three-state conclusion.
    probe: async (model) =>
      await probeModel(model, {
        provider: provider as unknown as ProbeStreamer,
        apiKey: getConfigKey() ?? "public",
      }),
  });
  registerCatalogRoutes(ctx, catalog);
  registerSettingsRoutes(ctx);
  // One model for every account so the answers compare like for like.
  // Prefer a model the user can see: the effective list excludes models a
  // probe judged dead but still includes hidden ones, and a check should
  // not measure quota against a model the user switched off. If every
  // effective model is hidden, keep the first effective one rather than
  // falling back to a model the live list does not offer.
  const checkModel = (): Model<Api> | undefined => {
    const effective = catalog.effectiveModels();
    return (
      effective.find((candidate) => !isHidden(candidate.id)) ??
      effective[0] ??
      (template !== undefined && !isHidden(template.id) ? template : undefined) ??
      builtinFreeModels().find((candidate) => !isHidden(candidate.id)) ??
      template ??
      builtinFreeModels()[0]
    );
  };
  const checkAccountWith = async (apiKey: string, sessionId?: string): Promise<AccountAccessCheck> => {
    const model = checkModel();
    if (model === undefined) return { status: "error", reason: "model" };
    return await checkAccountAccess(model, {
      provider: provider as unknown as ProbeStreamer,
      apiKey,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  };
  const fallbackSessionKey = randomUUID();
  const failover = createAccountFailover({
    readAccounts: readOpenCodeAccountRecords,
    checkKey: (apiKey, sessionId) => checkAccountWith(apiKey, sessionId),
    selectedAccount,
    currentSelection,
    switchAccount,
    useOpenCodeAccount,
    autoSwitchAccount,
  });
  const accountService = createOpenCodeAccountService({
    priceBook: createPriceBook({}),
    checkAccount: async (account) => await checkAccountWith(account.access),
  });
  registerAccountRoutes(ctx, accountService, () => ({
    selectedAccountId: currentSelection(),
    useOpenCodeAccount,
    apiKeyActive: hasApiKey(),
  }));

  provider = zenProvider(() => fallbackSessionKey, getConfigKey, { catalog });
  const withFailoverHook = <T extends { readonly sessionId?: unknown } | undefined>(options: T): T => {
    const sessionKey =
      typeof options?.sessionId === "string" ? options.sessionId : fallbackSessionKey;
    const hook: AccountFailoverHook = (inner) => failover.wrap(inner, sessionKey);
    return { ...(options ?? {}), [ACCOUNT_FAILOVER]: hook } as unknown as T;
  };
  const filtered = {
    ...provider,
    stream: ((...args: Parameters<typeof provider.stream>) =>
      provider.stream(args[0], args[1], withFailoverHook(args[2]))) as typeof provider.stream,
    streamSimple: ((...args: Parameters<typeof provider.streamSimple>) =>
      provider.streamSimple(args[0], args[1], withFailoverHook(args[2]))) as typeof provider.streamSimple,
    getModels: () => {
      // D4: lazy revalidation on read, fire-and-forget so a cold catalogue
      // never delays the read that triggered it. A first boot with no cache
      // legitimately reports no models until the first sync lands.
      void catalog.ensureFresh().catch(() => undefined);
      // D2: one availability round per local day, triggered the same way.
      // Gated on a real list first: with none adopted there is nothing to
      // probe, and a round would only stamp the day as done. `runProbes`
      // no-ops when today's round already ran, so this stays a single cheap
      // check per read.
      const snapshot = catalog.current();
      if (snapshot.source !== "none") void catalog.runProbes().catch(() => undefined);
      return provider.getModels().filter((m) => !isHidden(m.id));
    },
    // Required by the pi-ai Provider interface, so it stays even though this
    // host never calls it (zen-provider.ts records the verification). It is a
    // pass-through, not a second implementation: the gate work lives in the
    // catalogue, and both entry points now share one admissibility rule.
    refreshModels: (c: unknown) => (provider as { refreshModels: (c: unknown) => unknown }).refreshModels(c),
  };
  const auth = Object.freeze({
    credentials: new EphemeralCredentialStore() as unknown as CredentialStore,
    authContext: PI_AI_AUTH_CONTEXT,
  });
  const authModels = createModels(auth);
  authModels.setProvider(filtered as unknown as Parameters<typeof authModels.setProvider>[0]);
  const profile = Object.freeze({
    provider: PROVIDER_ID,
    displayName: "OpenCode Zen Free",
    piProvider: filtered,
    modelErrors: /* @__PURE__ */ new Map<string, string>(),
    configuredMaxTokens: /* @__PURE__ */ new Map<string, number>(),
    streamIdleTimeoutMs: 600 * 1_000,
    timeoutMs: 180_000,
    maxRequestImageBytes: 20 * 1024 * 1024,
    maxRequestImages: 50,
    imageOffloadCountQuantum: 10,
    requestImageBudgetCount: 20,
    requestImagePixelBudget: 2048 * 2048,
    maxImageBytes: 1024 * 1024,
    retryPolicy: resolveRetryPolicy(undefined, "opencode-free retryPolicy"),
    cacheRetention: "short" as const,
    transport: "sse" as const,
  });
  const profiles = /* @__PURE__ */ new Map([[PROVIDER_ID, profile]]);
  const adapter = new PiAiAdapter({
    profiles: () => profiles as unknown as ReturnType<PiAiAdapterOptions["profiles"]>,
    auth,
    resolveApiKey: async (route: string) => {
      if (route !== PROVIDER_ID) return undefined;
      // No try/catch: getConfigKey() is config-or-env-or-account-or-"public"
      // and cannot throw. The catch was unreachable and advertised an
      // AUTH_FAILED class that could never be produced.
      return getConfigKey() ?? "public";
    },
    resolveAttachments: () => ctx.get("attachments"),
  } as unknown as PiAiAdapterOptions);
  ctx.llm.registerAdapter([PROVIDER_ID], adapter);

  // Cover side-channels that bypass Models (direct compat transport, Pi core
  // flows calling fetch, axios/node-fetch style callers): same Zen identity,
  // no per-user config. Never let a side-channel patch failure break provider
  // registration.
  //
  // The three process-global patches hand back a restore function, and the host's
  // lifecycle convention (`ctx.effect`, the same one the catalogue routes already
  // use) is what puts them back. Without this, disabling the plugin left
  // `globalThis.fetch` and `node:http`/`node:https` wrapped for the rest of the
  // process — affecting the host and every other plugin, with no way to tell
  //.
  const restoreTransport: Array<() => void> = [];
  try {
    restoreTransport.push(patchCompatDirectTransport(() => undefined));
  } catch {
    // Main-path streaming still works without the compat patch.
  }
  try {
    restoreTransport.push(
      patchGlobalFetchForZen(() => undefined, needsOpenCodeCiphers() ? zenHttpsFetch : undefined),
    );
  } catch {
    // Wrappers above already cover the known paths.
  }
  try {
    restoreTransport.push(patchNodeHttpForZen(() => undefined));
  } catch {
    // Fetch-level coverage above is the common case.
  }
  ctx.effect(
    () => () => {
      for (const restore of restoreTransport) {
        try {
          restore();
        } catch {
          // Best effort: another instance may have already unwrapped.
        }
      }
    },
    "opencode-free: transport patches",
  );
}
