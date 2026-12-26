/**
 * DSH host plugin: registers the `opencode-zen-free` provider route on `ctx.llm` through DSH's
 * generic `PiAiAdapter`, and the routes the panel reads. Requests go straight to Zen over
 * pi-ai's transports; tools execute through DSH.
 */
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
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
import { createCatalog } from "./catalog.js";
import { cachePath } from "./catalog-cache.js";
import type { Catalog } from "./catalog.js";
import type { FetchLike, FetchLikeResponse } from "./catalog-list.js";
import { ANONYMOUS_KEY, PROVIDER_ID, ZEN_API_KEY_ENV } from "./zen-identity.js";
import { builtinFreeModels, builtinKnownApis, catalogTemplate } from "./zen-models.js";
import { patchCompatDirectTransport, patchGlobalFetchForZen, patchNodeHttpForZen } from "./zen-patches.js";
import { checkAccountAccess, probeModel } from "./zen-probe.js";
import type { AccountAccessCheck, ProbeStreamer } from "./zen-probe.js";
import { ACCOUNT_FAILOVER } from "./zen-request.js";
import type { AccountFailoverHook } from "./zen-request.js";
import { zenProvider } from "./zen-provider.js";
import { needsOpenCodeCiphers, zenHttpsFetch } from "./zen-tls.js";
import { isOpenCodeAccountUsable, readOpenCodeAccountRecords } from "./opencode-account.js";
import { createAccountFailover } from "./account-failover.js";
import { createOpenCodeAccountService } from "./opencode-account-usage.js";
import type { OpenCodeAccountService, OpenCodeSnapshotOptions } from "./opencode-account-usage.js";
import { createPriceBook } from "./zen-pricing.js";
import { ZenPiAiAdapter } from "./zen-adapter.js";

export { OPENCODE_SUMMARIZATION_PROMPT, swapCompactionPrompt } from "./zen-compaction.js";
export {
  ZEN_ACCOUNT_UNRESOLVED_429_GUIDANCE,
  ZEN_FAILURE_GUIDANCE,
  ZEN_KEY_UNRESOLVED_429_GUIDANCE,
  ZEN_TRANSPORT_GUIDANCE,
  classifyZenFailure,
  isModelUnavailableFailure,
} from "./zen-failures.js";
export {
  createTransportRecorder,
  describeTransportCause,
  isEncryptedContentError,
  stripStaleReasoning,
} from "./zen-fetch.js";
export { mapTransportErrorToGuidance } from "./zen-guidance.js";
export {
  ANONYMOUS_KEY,
  BASE_URL,
  OPENCODE_CLIENT,
  OPENCODE_PROJECT,
  OPENCODE_USER_AGENT,
  OPENCODE_CLI_VERSION,
  PROVIDER_ID,
  STATIC_ZEN_HEADERS,
  ZEN_API_KEY_ENV,
  freshSessionHeader,
  requestHeader,
  resolveZenApiKey,
  rotateSessionHeader,
  sessionHeader,
} from "./zen-identity.js";
export { builtinFreeModels, builtinKnownApis, catalogTemplate } from "./zen-models.js";
export { ACCOUNT_CHECK_MAX_TOKENS, checkAccountAccess, probeModel } from "./zen-probe.js";
export { fetchZenModelIds, freeModels, zenProvider } from "./zen-provider.js";
export type { AccountAccessCheck, ProbeDeps, ProbeOutcome, ProbeStreamer } from "./zen-probe.js";

export const name = "opencode-free";
// `webServer` backs the routes the panel reads.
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
   * On a 429 from a local OpenCode account, retry the same account on a fresh session and, if it
   * still fails, check and switch to another usable local OpenCode account. Defaults to true.
   * Explicit API keys and anonymous requests are never switched or retried.
   */
  readonly autoSwitchAccount?: boolean | undefined;
  /**
   * Local OpenCode credential id picked in the detail-page card. Empty means the account OpenCode
   * marks active. Stored in this plugin's own volatile row (never in OpenCode's database).
   */
  readonly openCodeAccountId?:
    | string
    | { readonly get: () => string | undefined }
    | undefined;
  // Volatile, or DSH does not serve the panel's form row. DSH passes a live ref; tests and
  // other hosts may pass a plain array.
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
 * v1 carries no persisted login in DSH: each request resolves the key from plugin config, the
 * environment, or (read-only) OpenCode's local credential database. The store below only satisfies
 * the `PiAiAdapter` seam; it holds nothing.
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
 * The payload of all three panel routes. Never a config value, and never the full model
 * records, which carry request-shaping internals.
 */
function catalogPayload(catalog: Catalog): Record<string, unknown> {
  const snapshot = catalog.current();
  return {
    visible: [...snapshot.visible],
    models: snapshot.capabilities.map((card) => ({ ...card })),
    source: snapshot.source,
    updatedAt: snapshot.updatedAt,
    // Entries whose cost could not be read. Non-zero means the list may be short.
    unclassified: snapshot.unclassified,
    refreshing: snapshot.refreshing,
    ...(snapshot.probedAt === undefined ? {} : { probedAt: snapshot.probedAt }),
    ...(snapshot.probeInconclusive === undefined ? {} : { probeInconclusive: snapshot.probeInconclusive }),
  };
}

/**
 * The plugin's own read/write face for the two volatile settings the detail card edits. The
 * remote `settings/describe` and `settings/mutate` RPCs are privileged and dsh-relay refuses
 * them for address-granted sessions, so the card cannot write through configForms there. This
 * route runs inside the host process and calls the same settings service locally.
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
    // `redactSecrets` keeps a configured API key out of this answer.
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
 * Same-origin fence for every route that mutates state or spends quota.
 *
 * A normal browser POST must carry an Origin/Referer matching Host. DSH Desktop is an additional
 * trusted caller: its main window is served from `dsh-app://app/`, and the Electron main process
 * validates that origin before forwarding. The forwarder strips `Origin`, so the host can see a
 * loopback Host with no origin pair or `dsh-app://app` in `Referer`.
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
  // The Host header must name THIS machine. Otherwise a DNS-rebinding page can make Origin and
  // Host agree with each other while pointing at evil.com.
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  if (!LOCAL_HOSTS.has(name.toLowerCase())) return false;
  const origin = (headers.origin ?? "").trim();
  if (origin === "") {
    const referer = (headers.referer ?? "").trim();
    // No browser provenance at all: the Desktop forwarder stripped both, or a local non-browser
    // client called the loopback route directly.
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
          // Awaited, so the panel repaints from the new list.
          catalog
            .forceRefresh()
            .catch(() => undefined)
            .then(() => sendJson(res, 200, catalogPayload(catalog)));
        };
        // POST starts a round and GET reports its progress, which the panel polls.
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
          // 202 at once: a round sends one request per model and can outlast the host's request
          // timeout. The body carries no progress, because `running` is not set yet and the
          // panel would read the round as finished.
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
              }
            }
          },
          "opencode-free: catalogue routes",
        );
      } catch (error) {
        // A missing route degrades the panel only.
        console.warn(`opencode-free: catalogue routes failed: ${(error as Error)?.message ?? error}`);
      }
    });
  } catch (error) {
    console.warn(`opencode-free: webServer wiring failed: ${(error as Error)?.message ?? error}`);
  }
}

/**
 * Register the card's local settings read/write route. It exposes only the two volatile fields
 * the card edits, namespaced by the plugin's own profile entry.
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
  // Priority: explicit plugin key -> OPENCODE_API_KEY -> selected OpenCode account OAuth token
  // (or the active account when none was picked) -> anonymous `public`.
  const rawAccountId: unknown = config?.openCodeAccountId;
  const configuredAccountId = (): string => liveConfigString(rawAccountId);
  // In-memory selection used when the settings service cannot persist an automatic switch. It is
  // dropped as soon as the configured value changes, so manual picks always win.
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
        // Same volatile row and operation the account card's POST uses; DSH feeds the change back
        // into liveConfigString without a restart.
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
  const hasApiKey = (): boolean =>
    configuredKey !== undefined || (process.env[ZEN_API_KEY_ENV]?.trim() ?? "") !== "";
  const getConfigKey = (): string | undefined =>
    configuredKey ||
    process.env[ZEN_API_KEY_ENV]?.trim() ||
    selectedAccount()?.access ||
    undefined;

  const template = catalogTemplate();
  // `hiddenModels` is read live, so the picker and a probe round always agree on it.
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
    hidden: isHidden,
    fetchImpl: ((url, init) =>
      fetch(url, init as RequestInit) as unknown as Promise<FetchLikeResponse>) as FetchLike,
    now: Date.now,
    // The provider needs the catalogue and the probe needs the provider, so this closure reads
    // `provider` at call time.
    probe: async (model) =>
      await probeModel(model, {
        provider: provider as unknown as ProbeStreamer,
        apiKey: getConfigKey() ?? ANONYMOUS_KEY,
      }),
  });
  registerCatalogRoutes(ctx, catalog);
  registerSettingsRoutes(ctx);
  // One model for every account so the answers compare like for like. Prefer a visible effective
  // model; if every effective model is hidden, keep the first effective one rather than falling
  // back to a model the live list does not offer.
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
      // Fire-and-forget, so a cold catalogue never delays the read that refreshes it.
      void catalog.ensureFresh().catch(() => undefined);
      // One round per local day, started the same way; without a list there is nothing to
      // probe.
      const snapshot = catalog.current();
      if (snapshot.source !== "none") void catalog.runProbes().catch(() => undefined);
      return provider.getModels().filter((m) => !isHidden(m.id));
    },
    // Required by the pi-ai Provider interface; DSH never calls it.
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
  // Unresolved 429s carry a non-retryable code so DSH's own retry loop leaves them alone;
  // ordinary RATE_LIMIT failures keep the default provider policy.
  const adapter = new ZenPiAiAdapter({
    profiles: () => profiles as unknown as ReturnType<PiAiAdapterOptions["profiles"]>,
    auth,
    resolveApiKey: async (route: string) => {
      if (route !== PROVIDER_ID) return undefined;
      return getConfigKey() ?? ANONYMOUS_KEY;
    },
    resolveAttachments: () => ctx.get("attachments"),
  } as unknown as PiAiAdapterOptions);
  ctx.llm.registerAdapter([PROVIDER_ID], adapter);

  // Requests that bypass the provider (compat transport, fetch, node:http) get the same Zen
  // identity. A failed patch must not break registration, and disposing the plugin undoes the
  // patches, which are process-wide.
  const restoreTransport: Array<() => void> = [];
  try {
    restoreTransport.push(patchCompatDirectTransport(() => undefined));
  } catch {
    // The provider still works without it.
  }
  try {
    restoreTransport.push(
      patchGlobalFetchForZen(() => undefined, needsOpenCodeCiphers() ? zenHttpsFetch : undefined),
    );
  } catch {
    // The known paths are already covered.
  }
  try {
    restoreTransport.push(patchNodeHttpForZen(() => undefined));
  } catch {
    // Fetch covers the common case.
  }
  ctx.effect(
    () => () => {
      for (const restore of restoreTransport) {
        try {
          restore();
        } catch {
          // Best effort.
        }
      }
    },
    "opencode-free: transport patches",
  );
}
