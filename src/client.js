/**
 * dsh-opencode-free — browser half (hand-written ModuleLoader bundle, no build step).
 *
 * ONE job: the card on this plugin's detail page (the plugins.bundle.config
 * seat, keyed by the package name) that toggles per-model visibility. Each
 * row flips one model id in this plugin's row Config form field
 * `hiddenModels`; the host filters those ids out of the model picker.
 *
 * The model list itself is NOT baked in here: the host owns the catalogue
 * (Zen's own model list + the live availability probe) and
 * serves it, so the rows always match what the picker can actually select. This
 * half reads that snapshot, writes `hiddenModels`, and offers the manual probe
 * that makes the host re-ask every model whether it still answers.
 *
 * Hand-written bundle rules (same shape as dsh-gitbash-shell):
 *   - ONE window.__ModuleLoader__.load({...}) call, id = package name;
 *   - require restricted to the client-module BASELINE whitelist
 *     (react and @deepseek-ai/dsh-client-ui-primitives only);
 *   - plain React.createElement, no JSX/TS; components at module level;
 *   - configForms is acquired lazily: a missing face must not take the card
 *     down with it;
 *   - copy ships zh/en inline (model ids are never translated); the lookup is
 *     live so a language switch repaints without a reload.
 */
window.__ModuleLoader__.load({
	id: "dsh-opencode-free",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		var React = require("react");
		var ui = require("@deepseek-ai/dsh-client-ui-primitives");

		var E = React.createElement;
		var useState = React.useState;
		var useEffect = React.useEffect;

		var TAG = "[opencode-free/client]";
		/** Dictionary namespace (this plugin's own t seat). */
		var NS = "opencodeFree";
		/** The settings namespace the HOST half serves (row id = plugin name). */
		var SETTINGS_NAMESPACE = "opencode-free";
		/** The Plugins page bundle-config seat key (package name). */
		var SLOT_KEY = "dsh-opencode-free";

		/**
		 * The host's catalogue endpoints. ABSOLUTE paths on purpose: this card
		 * renders under a client-side route, so a relative specifier would
		 * resolve against the route instead of the server root.
		 */
		var CATALOG_URL = "/dsh-opencode-free/api/catalog";
		var REFRESH_URL = "/dsh-opencode-free/api/refresh";
		var PROBE_URL = "/dsh-opencode-free/api/probe";
		var ACCOUNTS_URL = "/dsh-opencode-free/api/accounts";
		var CHECK_URL = "/dsh-opencode-free/api/account-check";
		var SETTINGS_URL = "/dsh-opencode-free/api/settings";

		// ── dictionaries (zh/en inline; model ids are never translated) ──────
		//
		// zh and en MUST carry the exact same key set: a key present in only one
		// falls back to the other at lookup time and reads as a half-translated
		// card.

		var zh = {
			"title": "模型显示",
			"cardDesc": "选择在模型选择器中显示的模型",
			"row.visible": "显示",
			"row.hidden": "已隐藏",
			"hint": "隐藏后，该模型不会出现在模型选择器中；重新打开即可恢复。",
			"error": "写入失败",
			"readOnly": "当前连接无法写入插件设置（例如通过 dsh-relay 的地址授权访问）。模型列表和账号用量仍可查看；隐藏模型和选择账号暂为只读。",
			"loading": "正在读取模型目录…",
			"loadFailed": "读取模型目录失败，宿主暂时没有回应。",
			"notSynced": "尚未从 Zen 取得模型清单；首次刷新成功后会显示在这里。",
			"refresh": "立即刷新",
			"refreshing": "刷新中…",
			"probe": "立即探测",
			"probing": "探测中…",
			"probeFailed": "探测请求失败，模型显示保持不变，可重试。",
			"probeUntrusted": "本轮有模型没能测到（上游限流、匿名层被拒或网络异常），这些模型的显示保持不变。",
			"probedAt": "上次探测",
			"unclassified": "Zen 清单中有对话模型的价格无法读取，已排除、不会当作免费，清单可能偏短。数量：",
			"probing.now": "正在探测",
			"probing.waiting": "等待中",
			"probing.failed": "探测失败",
			"probing.done": "探测完成",
			"probing.ok": "成功",
			"probing.fail": "失败",
			"probing.removed": "本轮下架",
			"probing.unprobed": "本轮未探测",
			"probing.andMore": "等",
			"probing.unmeasured": "未测到",
			"probing.reconfirmed": "复核仍不可用",
			"probing.roundRefused": "本轮没能测到这些模型",
			"probing.notModelFault": "这是上游当时的回应，不是该模型的结论",
			"probing.retryHint": "点「立即探测」可重测",
			"reason.dead": "已下架",
			"reason.notlisted": "Zen 未提供",
			"reason.timeout": "探测超时",
			"reason.transport": "连接失败",
			"reason.anongated": "匿名层被拒",
			"reason.unresolved429": "429 未判定",
			"reason.quota": "额度用尽",
			"reason.badkey": "key 无效",
			"reason.unknown": "无响应",
			"reason.error": "探测异常",
			"advice.anongated": "上游当时拒绝了匿名层请求；挂 key 只能提高额度，不保证解除拒绝",
			"advice.unresolved429": "可能是匿名额度用尽，也可能是准入拒绝；在同一 IP 用官方 OpenCode 试一次即可分辨",
			"advice.quota": "额度或速率用尽，稍后重试",
			"advice.badkey": "检查 key 是否正确",
			"advice.keyhint": "key 只能提高额度，不能改变模型清单",
			"marker.freetier": "上游回了 FreeTierError（免费层准入被拒）",
			"marker.nosession": "上游回了 MissingSessionID（请求没带上会话标识）",
			"marker.opencodeonly": "上游说这个请求只能由 OpenCode 客户端发出",
			"badge.vision": "视觉",
			"badge.thinking": "思考",
			"legend.vision": "多模态视觉",
			"legend.thinking": "思考推理",
			"empty": "当前没有可显示的模型。",
			"accounts.title": "OpenCode 账号",
			"accounts.desc": "选择此插件调用的本地 OpenCode OAuth 账号；配置了 key 或环境变量时，key 仍然优先。",
			"accounts.refresh": "刷新用量",
			"accounts.refreshing": "刷新中…",
			"accounts.check": "检查额度",
			"accounts.checking": "检查中…",
			"accounts.checkDesc": "每个账号发送一次最小请求（约 16 个输出 token），看谁能正常回答、谁报告额度用尽。",
			"accounts.checkFailed": "检查额度失败，保留上次结果。",
			"accounts.checkOk": "额度正常",
			"accounts.checkQuota": "额度用尽",
			"accounts.checkError": "检查失败",
			"accounts.checkIp": "IP",
			"accounts.checkedAt": "检查于",
			"accounts.loading": "正在读取本地账号与用量…",
			"accounts.loadFailed": "读取账号信息失败，宿主暂时没有回应。",
			"accounts.refreshFailed": "刷新账号用量失败，保留上次结果。",
			"accounts.empty": "本地 OpenCode 数据库中没有 OAuth 账号。",
			"accounts.auto": "跟随 OpenCode 激活账号",
			"accounts.selected": "已选",
			"accounts.active": "激活",
			"accounts.expired": "已过期",
			"accounts.unusable": "不可用",
			"accounts.effectiveLabel": "当前生效",
			"accounts.effectiveNone": "未使用本地账号（使用 key 或匿名 public）",
			"accounts.selectedMissing": "所选账号不在本地数据库中，已回退为匿名（public）。",
			"accounts.today": "今日用量（自约 03:00 MSK 起）",
			"accounts.todayUnavailable": "今日用量不可用",
			"accounts.usage": "近 30 天用量",
			"accounts.tokens": "总令牌",
			"accounts.input": "输入",
			"accounts.output": "输出",
			"accounts.cacheRead": "缓存读取",
			"accounts.cacheWrite": "缓存写入",
			"accounts.requests": "请求",
			"accounts.cost": "费用",
			"accounts.saved": "已节省（估算）",
			"accounts.savingsTotal": "所有账号节省合计",
			"accounts.savedToday": "今日",
			"accounts.savedMonth": "近 30 天",
			"accounts.savedHint": "DeepSeek 模型按 DeepSeek API 官方高峰价估算，其余按同款 Zen 付费价估算；无参考价格的令牌不计入。",
			"accounts.unpriced": "未计入估算（无参考价格）的令牌：",
			"accounts.usageUnavailable": "用量数据不可用",
			"accounts.quota": "额度",
			"accounts.quotaNone": "免费层：上游未提供额度接口数据。",
			"accounts.quotaUnavailable": "额度数据不可用",
			"accounts.budget": "预算",
			"accounts.reset": "重置",
			"accounts.window.rolling": "滚动窗口",
			"accounts.window.weekly": "每周",
			"accounts.window.monthly": "每月",
			"accounts.status.ratelimited": "已限流",
			"accounts.issue.expired": "凭据已过期",
			"accounts.issue.unusable": "凭据不可用",
			"accounts.issue.unauthorized": "未授权",
			"accounts.issue.forbidden": "无权限",
			"accounts.issue.ratelimited": "被限流",
			"accounts.issue.network": "网络错误",
			"accounts.issue.timeout": "请求超时",
			"accounts.issue.invalid": "数据无效",
			"accounts.issue.model": "模型不可用",
			"accounts.issue.http": "上游错误",
			"accounts.writeFailed": "切换账号失败"
		};

		var en = {
			"title": "Model visibility",
			"cardDesc": "Choose which models appear in the model picker",
			"row.visible": "Shown",
			"row.hidden": "Hidden",
			"hint": "Hidden models disappear from the model picker; turn them back on to restore.",
			"error": "Write failed",
			"readOnly": "This connection cannot change plugin settings (for example, an address-granted dsh-relay session). The model list and account usage remain visible; hidden models and account selection are read-only.",
			"loading": "Loading the model catalogue…",
			"loadFailed": "Could not load the model catalogue — the host did not answer.",
			"notSynced": "The model list has not been fetched from Zen yet; it appears here after the first successful refresh.",
			"refresh": "Refresh now",
			"refreshing": "Refreshing…",
			"probe": "Probe now",
			"probing": "Probing…",
			"probeFailed": "The probe request failed; visibility is unchanged. You can retry.",
			"probeUntrusted": "Some models could not be measured this round (upstream throttling, the anonymous tier refusing, or a network error); those models keep their current visibility.",
			"probedAt": "Last probe",
			"unclassified": "Some chat models in Zen's list have a price this plugin could not read; they are excluded, never assumed free, so the list may be short. Count:",
			"probing.now": "Probing",
			"probing.waiting": "Waiting",
			"probing.failed": "Failed",
			"probing.done": "Probe complete",
			"probing.ok": "OK",
			"probing.fail": "Failed",
			"probing.removed": "Removed this round",
			"probing.unprobed": "Not probed",
			"probing.andMore": "and",
			"probing.unmeasured": "Not measured",
			"probing.reconfirmed": "Re-confirmed gone",
			"probing.roundRefused": "These models could not be measured this round",
			"probing.notModelFault": "that was the upstream's answer at the time, not a verdict on the model",
			"probing.retryHint": "press “Probe now” to retry",
			"reason.dead": "Gone",
			"reason.notlisted": "Not offered",
			"reason.timeout": "Timed out",
			"reason.transport": "Connection failed",
			"reason.anongated": "Anon tier refused",
			"reason.unresolved429": "429, cause unknown",
			"reason.quota": "Quota used up",
			"reason.badkey": "Bad key",
			"reason.unknown": "No response",
			"reason.error": "Probe error",
			"advice.anongated": "the upstream refused the anonymous request at the time; a key raises the quota but is not guaranteed to lift the refusal",
			"advice.unresolved429": "either the anonymous quota is used up or the request was refused — one try with official OpenCode on the same IP tells which",
			"advice.quota": "quota or rate limit hit — retry later",
			"advice.badkey": "check that the key is correct",
			"advice.keyhint": "a key raises the quota; it does not change the model list",
			"marker.freetier": "upstream answered FreeTierError (free-tier admission refused)",
			"marker.nosession": "upstream answered MissingSessionID (the request carried no session id)",
			"marker.opencodeonly": "upstream says only the OpenCode client may send this",
			"badge.vision": "Vision",
			"badge.thinking": "Thinking",
			"legend.vision": "Multimodal vision",
			"legend.thinking": "Reasoning",
			"empty": "No models are available right now.",
			"accounts.title": "OpenCode account",
			"accounts.desc": "Choose the local OpenCode OAuth account this plugin uses; a configured key or environment variable still takes priority.",
			"accounts.refresh": "Refresh usage",
			"accounts.refreshing": "Refreshing…",
			"accounts.check": "Check quota",
			"accounts.checking": "Checking…",
			"accounts.checkDesc": "Sends one minimal request per account (about 16 output tokens) to see which accounts answer and which report quota exhausted.",
			"accounts.checkFailed": "Could not check quotas; the previous result is kept.",
			"accounts.checkOk": "Quota OK",
			"accounts.checkQuota": "Quota exhausted",
			"accounts.checkError": "Check failed",
			"accounts.checkIp": "IP",
			"accounts.checkedAt": "Checked",
			"accounts.loading": "Loading local accounts and usage…",
			"accounts.loadFailed": "Could not load account details — the host did not answer.",
			"accounts.refreshFailed": "Could not refresh account usage; the previous result is kept.",
			"accounts.empty": "No OAuth account was found in the local OpenCode database.",
			"accounts.auto": "Follow the active OpenCode account",
			"accounts.selected": "Selected",
			"accounts.active": "Active",
			"accounts.expired": "Expired",
			"accounts.unusable": "Unusable",
			"accounts.effectiveLabel": "In use",
			"accounts.effectiveNone": "No local account (key or anonymous public)",
			"accounts.selectedMissing": "The selected account is not in the local database, so requests fall back to anonymous public.",
			"accounts.today": "Today's usage (from ~03:00 MSK)",
			"accounts.todayUnavailable": "Today's usage is unavailable",
			"accounts.usage": "Usage, last 30 days",
			"accounts.tokens": "Total tokens",
			"accounts.input": "Input",
			"accounts.output": "Output",
			"accounts.cacheRead": "Cache read",
			"accounts.cacheWrite": "Cache write",
			"accounts.requests": "Requests",
			"accounts.cost": "Cost",
			"accounts.saved": "Saved (est.)",
			"accounts.savingsTotal": "Saved across all accounts",
			"accounts.savedToday": "Today",
			"accounts.savedMonth": "Last 30 days",
			"accounts.savedHint": "DeepSeek models use official DeepSeek API peak rates; other models use the paid Zen list price for the same model. Tokens without a reference price are excluded.",
			"accounts.unpriced": "Tokens excluded from the estimate (no reference price): ",
			"accounts.usageUnavailable": "Usage data is unavailable",
			"accounts.quota": "Quota",
			"accounts.quotaNone": "Free tier: the upstream exposes no quota API data.",
			"accounts.quotaUnavailable": "Quota data is unavailable",
			"accounts.budget": "Budget",
			"accounts.reset": "Resets",
			"accounts.window.rolling": "Rolling",
			"accounts.window.weekly": "Weekly",
			"accounts.window.monthly": "Monthly",
			"accounts.status.ratelimited": "Rate limited",
			"accounts.issue.expired": "Credential expired",
			"accounts.issue.unusable": "Credential unusable",
			"accounts.issue.unauthorized": "Unauthorized",
			"accounts.issue.forbidden": "Forbidden",
			"accounts.issue.ratelimited": "Rate limited",
			"accounts.issue.network": "Network error",
			"accounts.issue.timeout": "Timed out",
			"accounts.issue.invalid": "Invalid response",
			"accounts.issue.model": "Model unavailable",
			"accounts.issue.http": "Upstream error",
			"accounts.writeFailed": "Could not switch account"
		};

		// ── locale resolution (live: read per lookup) ─────────────────────────

		function hasOwnKey(bag, key) {
			return Object.prototype.hasOwnProperty.call(bag, key);
		}

		function dictionaryFor(active) {
			var raw = active === undefined || active === null || active === "" ? "en" : String(active);
			var tag = raw.toLowerCase().replace(/_/g, "-");
			if (tag.split("-")[0] === "zh") return zh;
			return en;
		}

		function activeLocaleOf(ctx) {
			var active = "";
			try {
				var locale = ctx.get("locale");
				if (locale !== undefined && typeof locale.getSnapshot === "function") {
					var snapshot = locale.getSnapshot();
					if (snapshot !== null && typeof snapshot === "object" && typeof snapshot.active === "string") active = snapshot.active;
				}
			} catch (error) { /* fall through to the browser */ }
			if (active === "" && typeof navigator === "object" && navigator !== null && typeof navigator.language === "string") active = navigator.language;
			return active;
		}

		function translatorOf(ctx) {
			var cachedTag = null;
			var cachedDict = null;
			return function (key) {
				var tag = activeLocaleOf(ctx);
				if (tag !== cachedTag) { cachedTag = tag; cachedDict = dictionaryFor(tag); }
				if (hasOwnKey(cachedDict, key)) return cachedDict[key];
				return hasOwnKey(en, key) ? en[key] : key;
			};
		}

		// ── styles (opf- prefixed) ────────────────────────────────────────────
		//
		// Apple-card look from the approved mock: literal palette, self-contained
		// white card so it reads the same on any host theme. Class names stay
		// opf- namespaced so they cannot collide with the host page.

		var STYLE_ID = "dsh-opencode-free-style";

		var CSS = [
			".opf-card{display:flex;flex-direction:column;max-width:720px;background:#FFFFFF;border:1px solid rgba(229,229,234,.8);border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.06),0 1px 3px rgba(0,0,0,.04);overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;-webkit-font-smoothing:antialiased}",
			".opf-head{padding:28px 28px 20px}",
			".opf-title{font-size:22px;font-weight:600;letter-spacing:-.01em;line-height:1.3;color:#1D1D1F}",
			".opf-desc{margin:4px 0 20px;font-size:13px;line-height:1.5;color:#6B6B72}",
			".opf-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}",
			".opf-actions{display:flex;align-items:center;gap:10px}",
			".opf-btn{display:inline-flex;align-items:center;gap:6px;font:inherit;font-size:13px;font-weight:500;padding:6px 14px;border-radius:8px;border:1px solid #E5E5EA;background:#F5F5F7;color:#1D1D1F;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.04);transition:background-color .15s ease-out}",
			".opf-btn:hover{background:#EBEBEF}",
			".opf-btn:active{background:#E2E2E6}",
			".opf-btn[disabled]{opacity:.55;cursor:default}",
			".opf-btn svg{width:14px;height:14px;color:#515154;flex:none}",
			".opf-stamp{display:flex;align-items:center;gap:6px;margin:0;font-size:12px;line-height:1.5;color:#6B6B72}",
			".opf-dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#34C759;flex:none}",
			".opf-body{padding:8px 28px}",
			".opf-list{display:flex;flex-direction:column;border:1px solid #E5E5EA;border-radius:12px;overflow:hidden;background:#FFFFFF;box-shadow:0 1px 2px rgba(0,0,0,.02)}",
			".opf-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px;font-size:13px;cursor:pointer;color:#1D1D1F}",
			".opf-row+.opf-row{border-top:1px solid rgba(229,229,234,.7)}",
			".opf-row:hover{background:#F9F9FB}",
			".opf-main{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding-right:12px}",
			".opf-id{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:'SF Mono',Monaco,Menlo,Consolas,'Liberation Mono','Courier New',monospace;font-size:13px;font-weight:500;letter-spacing:-.01em;color:#1D1D1F}",
			".opf-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:9999px;font-size:11px;font-weight:500;line-height:1.6;white-space:nowrap;user-select:none}",
			".opf-badge svg{width:12px;height:12px;flex:none}",
			".opf-badge-vision{background:rgba(48,176,199,.10);color:#00737F;border:1px solid rgba(48,176,199,.25)}",
			".opf-badge-think{background:rgba(255,69,58,.08);color:#C22C22;border:1px solid rgba(255,69,58,.20)}",
			".opf-badge-think svg{width:10px;height:10px}",
			".opf-side{display:flex;align-items:center;gap:12px;flex:none}",
			".opf-state{font-size:13px;color:#6B6B72;user-select:none}",
			".opf-state.on{color:#1D1D1F;font-weight:500}",
			".opf-switch{position:relative;display:inline-flex;align-items:center;cursor:pointer;user-select:none}",
			".opf-switch input{position:absolute;opacity:0;width:0;height:0}",
			".opf-track{width:44px;height:26px;background:#E9E9EA;border-radius:9999px;transition:background-color .28s cubic-bezier(.4,0,.2,1);position:relative}",
			".opf-thumb{position:absolute;top:2px;left:2px;width:22px;height:22px;background:#FFFFFF;border-radius:50%;box-shadow:0 1.5px 3px rgba(0,0,0,.15),0 1px 1px rgba(0,0,0,.06);transition:transform .28s cubic-bezier(.4,0,.2,1)}",
			".opf-switch input:checked+.opf-track{background:#34C759}",
			".opf-switch input:checked+.opf-track .opf-thumb{transform:translateX(18px)}",
			".opf-switch input:focus-visible+.opf-track{box-shadow:0 0 0 3px rgba(51,112,255,.45);outline:2px solid transparent}",
			".opf-row:focus-within{background:#F0F5FF}",
			".opf-row:focus-within .opf-id{text-decoration:underline;text-underline-offset:2px}",
			".opf-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 28px 24px}",
			".opf-hint{margin:0;font-size:12px;line-height:1.6;color:#6B6B72}",
			".opf-legend{display:flex;align-items:center;gap:10px;flex:none}",
			".opf-note{margin:0;font-size:12px;line-height:1.6;color:#6B6B72}",
			".opf-error{margin:0;font-size:12px;color:#C22C22}",
			"@keyframes opf-spin{to{transform:rotate(360deg)}}",
			"@keyframes opf-ping{0%{transform:scale(1);opacity:.75}80%,100%{transform:scale(2.4);opacity:0}}",
			".opf-spin{animation:opf-spin 1s linear infinite}",
			".opf-btn-probing{color:#0071E3 !important;background:rgba(0,113,227,.10) !important;border-color:rgba(0,113,227,.30) !important}",
			".opf-btn-probing svg{color:#0071E3 !important}",
			".opf-capsule{display:inline-flex;align-items:center;gap:8px;background:#F5F5F7;border:1px solid #E5E5EA;border-radius:9999px;padding:4px 12px;font-size:12px;box-shadow:0 1px 2px rgba(0,0,0,.04);white-space:nowrap}",
			".opf-pingwrap{position:relative;display:inline-flex;width:8px;height:8px;flex:none}",
			".opf-pingring{position:absolute;display:inline-flex;width:100%;height:100%;border-radius:50%;background:#0071E3;animation:opf-ping 1.4s cubic-bezier(0,0,.2,1) infinite}",
			".opf-pingdot{position:relative;display:inline-flex;width:8px;height:8px;border-radius:50%;background:#0071E3}",
			".opf-capsulelabel{color:#1D1D1F;font-weight:500}",
			".opf-count{font-family:'SF Mono',Monaco,Menlo,Consolas,monospace;font-size:11px;color:#0060C0}",
			".opf-bar{width:56px;height:6px;background:#E5E5EA;border-radius:9999px;overflow:hidden;flex:none}",
			".opf-fill{height:100%;background:#0071E3;border-radius:9999px;transition:width .3s ease-out}",
			".opf-probe{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:9999px;font-size:12px;font-weight:500;line-height:1.6;white-space:nowrap;user-select:none}",
			".opf-probe svg{width:14px;height:14px;flex:none}",
			".opf-probe-ms{font-family:'SF Mono',Monaco,Menlo,Consolas,monospace;font-size:11px}",
			".opf-probe-ok{background:rgba(52,199,89,.10);color:#1B7F32}",
			".opf-probe-fail{background:rgba(255,59,48,.10);color:#C9251B}",
			".opf-probe-busy{background:rgba(0,113,227,.10);color:#0071E3}",
			".opf-probe-wait{background:rgba(229,229,234,.50);color:#6B6B72}",
			".opf-waitdot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#C7C7CC;flex:none}",
			".opf-capsule-done{background:rgba(52,199,89,.10);border-color:rgba(52,199,89,.28)}",
			".opf-capsule-done .opf-capsulelabel{color:#1D1D1F}",
			".opf-capsule-done .opf-pingdot,.opf-capsule-done .opf-pingring{background:#34C759;animation:none;opacity:1}",
			".opf-capsule-mixed{background:rgba(255,149,0,.10);border-color:rgba(255,149,0,.30)}",
			".opf-capsule-mixed .opf-pingdot,.opf-capsule-mixed .opf-pingring{background:#FF9500;animation:none;opacity:1}",
			".opf-capsule-ok{color:#1D1D1F;font-weight:500}",
			".opf-capsule-oknum{font-family:'SF Mono',Monaco,Menlo,Consolas,monospace;font-size:11px;color:#1B7F32}",
			".opf-capsule-badnum{font-family:'SF Mono',Monaco,Menlo,Consolas,monospace;font-size:11px;color:#C9251B}",
			".opf-summaryline{display:flex;align-items:baseline;gap:6px;margin:0;font-size:12px;line-height:1.6;color:#6B6B72}",
			".opf-capsule-gone{color:#8A5200;font-weight:500;padding-left:2px;border-left:1px solid rgba(0,0,0,.08)}",
			".opf-capsule-skip{font-family:'SF Mono',Monaco,Menlo,Consolas,monospace;font-size:11px;color:#6B6B72}",
			".opf-row-probing{background:rgba(0,113,227,.02)}",
			".opf-row-probing:hover{background:rgba(0,113,227,.04)}",
			".opf-row-waiting{opacity:.8}",
			".opf-accounts{margin:20px 0 16px;padding-top:16px;border-top:1px solid #E5E5EA}",
			".opf-accounts-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}",
			".opf-subtitle{font-size:15px;font-weight:600;line-height:1.4;color:#1D1D1F}",
			".opf-subdesc{margin:4px 0 0;font-size:12px;line-height:1.6;color:#6B6B72}",
			".opf-account-list{display:flex;flex-direction:column;gap:8px;margin-top:10px}",
			".opf-account{border:1px solid #E5E5EA;border-radius:12px;padding:12px 14px;background:#FFFFFF;box-shadow:0 1px 2px rgba(0,0,0,.02)}",
			".opf-account-selected{border-color:#0071E3;background:rgba(0,113,227,.04)}",
			".opf-account-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}",
			".opf-account-pick{display:inline-flex;align-items:center;gap:8px;min-width:0;font-size:13px;font-weight:500;color:#1D1D1F;cursor:pointer}",
			".opf-account-pick input{margin:0;accent-color:#0071E3}",
			".opf-account-pick input:focus-visible{outline:2px solid #0071E3;outline-offset:2px}",
			".opf-account-email{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".opf-account-id{margin-top:4px;font-size:11px;color:#6B6B72}",
			".opf-account-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
			".opf-badge-active{background:rgba(52,199,89,.10);color:#1B7F32;border:1px solid rgba(52,199,89,.25)}",
			".opf-badge-choice{background:rgba(0,113,227,.10);color:#0060C0;border:1px solid rgba(0,113,227,.25)}",
			".opf-badge-warn{background:rgba(255,149,0,.10);color:#8A5200;border:1px solid rgba(255,149,0,.30)}",
			".opf-badge-bad{background:rgba(255,59,48,.10);color:#C9251B;border:1px solid rgba(255,59,48,.25)}",
			".opf-usage,.opf-quota{margin-top:10px}",
			".opf-usage-title,.opf-quota-title{font-size:12px;font-weight:600;color:#1D1D1F}",
			".opf-usage-grid{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:4px;font-size:12px}",
			".opf-stat{display:inline-flex;align-items:baseline;gap:4px}",
			".opf-stat-label{color:#6B6B72}",
			".opf-stat-value{font-family:'SF Mono',Monaco,Menlo,Consolas,monospace;font-size:11px;color:#1D1D1F}",
			".opf-quota-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:12px;color:#1D1D1F}",
			".opf-quota-label{font-weight:500}",
			".opf-quota-detail{color:#6B6B72}",
			".opf-account-check{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}",
			".opf-account-note{margin:6px 0 0;font-size:12px;line-height:1.6;color:#6B6B72}",
			".opf-savings{margin-top:12px;padding:10px 12px;border:1px solid #E5E5EA;border-radius:10px;background:#F9F9FB}"
		].join("\n");

		function ensureStyles() {
			try {
				if (typeof document === "undefined" || typeof document.getElementById !== "function") return function () {};
				if (document.getElementById(STYLE_ID)) return function () {};
				var style = document.createElement("style");
				style.id = STYLE_ID;
				style.textContent = CSS;
				document.head.appendChild(style);
				return function () {
					try {
						if (style.parentNode) style.parentNode.removeChild(style);
					} catch (error) { /* best effort */ }
				};
			} catch (error) {
				return function () {};
			}
		}

		/** Defensive primitives lookup: an unknown icon name degrades to null. */
		function icon(name) {
			try {
				var component = ui && ui[name];
				return typeof component === "function" ? component : null;
			} catch (error) {
				return null;
			}
		}

		// ── inline artwork (the mock's own icons, hand-copied) ────────────────
		//
		// The host's icon set has no refresh/magnifier/eye/star that match the
		// approved mock, and the client bundle may only require react plus the
		// ui primitives — so the four glyphs ship here as static SVG. They use
		// currentColor throughout and inherit their size from CSS.

		function svgIcon(paths, strokeWidth) {
			var attrs = strokeWidth === 0
				? { fill: "currentColor", viewBox: "0 0 24 24", "aria-hidden": "true" }
				: {
					fill: "none",
					stroke: "currentColor",
					strokeWidth: strokeWidth,
					viewBox: "0 0 24 24",
					"aria-hidden": "true",
				};
			return E.apply(null, ["svg", attrs].concat(paths.map(function (d) {
				return E("path", {
					key: d.slice(0, 24),
					d: d,
					strokeLinecap: "round",
					strokeLinejoin: "round",
				});
			})));
		}

		var ICON_REFRESH = "M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99";
		var ICON_SEARCH = "M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z";
		var ICON_EYE_OUTLINE = "M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z";
		var ICON_EYE_PUPIL = "M15 12a3 3 0 11-6 0 3 3 0 016 0z";
		var ICON_STAR = "M12 2l2.4 6.9 7.1.3-5.5 4.5 1.9 6.9-5.9-4-5.9 4 1.9-6.9-5.5-4.5 7.1-.3L12 2z";
		var ICON_CHECK = "M4.5 12.75l6 6 9-13.5";
		var ICON_CROSS = "M6 18L18 6M6 6l12 12";

		function refreshIcon() { return svgIcon([ICON_REFRESH], 2.2); }
		function searchIcon() { return svgIcon([ICON_SEARCH], 2.2); }
		function eyeIcon() { return svgIcon([ICON_EYE_OUTLINE, ICON_EYE_PUPIL], 2); }
		function starIcon() { return svgIcon([ICON_STAR], 0); }
		function checkIcon() { return svgIcon([ICON_CHECK], 2.4); }
		function crossIcon() { return svgIcon([ICON_CROSS], 2.4); }

		/** Loading spinner from the mock: faint ring plus a solid arc. */
		function spinnerIcon(spinning) {
			return E("svg",
				{
					className: spinning ? "opf-spin" : undefined,
					fill: "none",
					viewBox: "0 0 24 24",
					"aria-hidden": "true",
				},
				E("circle", { cx: "12", cy: "12", r: "10", stroke: "currentColor", strokeWidth: "3.5", opacity: "0.25" }),
				E("path", {
					d: "M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z",
					fill: "currentColor",
					opacity: "0.9",
				}));
		}

		/** Display names for thinking levels: "xhigh" reads "XHigh", not "Xhigh". */
		var LEVEL_LABELS = { minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" };

		function levelLabel(level) {
			if (typeof level !== "string" || level === "") return "";
			if (Object.prototype.hasOwnProperty.call(LEVEL_LABELS, level)) return LEVEL_LABELS[level];
			return level.charAt(0).toUpperCase() + level.slice(1);
		}

		/** The mock's timestamp: `2026/9/29 23:30:17`, not a locale string. */
		function stampOf(ms) {
			try {
				var d = new Date(ms);
				if (isNaN(d.getTime())) return "";
				var pad = function (n) { return (n < 10 ? "0" : "") + n; };
				return d.getFullYear() + "/" + (d.getMonth() + 1) + "/" + d.getDate() +
					" " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
			} catch (error) {
				return "";
			}
		}

		// ── error boundary (the dsh-better-workspace QuietBoundary pattern) ───

		/** A render failure degrades THIS card, never the detail page. */
		function QuietBoundary(props) {}
		QuietBoundary.prototype = Object.create(React.Component.prototype);
		QuietBoundary.prototype.constructor = QuietBoundary;
		QuietBoundary.state = { failed: false };
		QuietBoundary.getDerivedStateFromError = function () { return { failed: true }; };
		QuietBoundary.prototype.componentDidCatch = function (error) {
			console.warn(TAG + " card render failed:", error && error.message ? error.message : error);
		};
		QuietBoundary.prototype.render = function () {
			if (this.state && this.state.failed) return null;
			return this.props.children;
		};

		// ── live locale (repaint the card on a language switch) ───────────────

		function LocaleLive(props) {
			var tickState = useState(0);
			var tick = tickState[0];
			var setTick = tickState[1];
			void tick;

			useEffect(function () {
				var locale = props.ctx && typeof props.ctx.get === "function" ? props.ctx.get("locale") : undefined;
				if (locale === undefined || typeof locale.subscribe !== "function") return undefined;
				var unsubscribe = locale.subscribe(function () { setTick(function (value) { return value + 1; }); });
				return typeof unsubscribe === "function" ? unsubscribe : undefined;
			}, []);

			return E(QuietBoundary, null, E(ModelsCard, Object.assign({}, props.cardProps, { t: props.t })));
		}

		// ── catalogue reads (the host owns the list; this half only reads it) ──

		/**
		 * Normalize one host snapshot. A malformed payload is a RENDERED state
		 * (the card shows a failure line), never an exception: the rows must
		 * not take the detail page down.
		 * @param payload - the endpoint's parsed JSON body.
		 * @returns a snapshot, or null when the body is not usable.
		 */
		function readSnapshot(payload) {
			if (payload === null || typeof payload !== "object") return null;
			var names = function (value) {
				if (!Array.isArray(value)) return [];
				var out = [];
				for (var i = 0; i < value.length; i++) {
					if (typeof value[i] === "string" && value[i] !== "" && out.indexOf(value[i]) === -1) out.push(value[i]);
				}
				return out;
			};
			// Capability cards, one per visible id: `{id, image, thinking}`.
			// A malformed card is dropped, never fatal — the row still renders,
			// just without its badges.
			var cards = {};
			if (Array.isArray(payload.models)) {
				for (var k = 0; k < payload.models.length; k++) {
					var card = payload.models[k];
					if (card === null || typeof card !== "object") continue;
					if (typeof card.id !== "string" || card.id === "") continue;
					cards[card.id] = {
						image: card.image === true,
						thinking: typeof card.thinking === "string" && card.thinking !== "" ? card.thinking : null,
					};
				}
			}
			return {
				visible: names(payload.visible),
				cards: cards,
				source: typeof payload.source === "string" ? payload.source : "unknown",
				/* Probe facts are OPTIONAL: a host older than the probe feature
				   simply omits them, and the card degrades to "never probed"
				   rather than failing to render. */
				probedAt: typeof payload.probedAt === "number" && isFinite(payload.probedAt) ? payload.probedAt : null,
				probeInconclusive: payload.probeInconclusive === true,
				/* Optional too: a host that predates the report simply omits it.
				   A count only; it never becomes a row. */
				unclassified: typeof payload.unclassified === "number" && isFinite(payload.unclassified) && payload.unclassified > 0
					? Math.floor(payload.unclassified)
					: 0
				// No `probe` key, and that is deliberate: the host answered the probe
				// POST with the SAME catalogPayload() the GET route uses, and it has
				// never carried progress. The 202 POST exists so a click does not
				// block for minutes; live progress belongs to the GET endpoint
				// alone. Reading a field nobody sends only teaches the next reader
				// that it does.
			};
		}

		// Every request carries a deadline. Without one, a host that accepts the
		// connection and then goes quiet leaves the promise pending forever, so
		// setBusy(false) / setProbing(false) never run and BOTH toolbar buttons stay
		// disabled until the page is reloaded.
		var REQUEST_TIMEOUT_MS = 20000;
		function getJSON(url, options, timeoutMs) {
			var merged = Object.assign({}, options);
			if (typeof AbortSignal === "function" && typeof AbortSignal.timeout === "function") {
				merged.signal = AbortSignal.timeout(
					typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : REQUEST_TIMEOUT_MS
				);
			}
			return fetch(url, merged);
		}

		/** GET the current catalogue. Resolves null on any failure. */
		function loadCatalog() {
			if (typeof fetch !== "function") return Promise.resolve(null);
			try {
				return Promise.resolve(getJSON(CATALOG_URL, { headers: { accept: "application/json" } }))
					.then(function (response) { return response && response.ok ? response.json() : null; })
					.then(readSnapshot)
					.catch(function (error) {
						console.warn(TAG + " catalogue read failed:", error && error.message ? error.message : error);
						return null;
					});
			} catch (error) {
				console.warn(TAG + " catalogue read threw:", error && error.message ? error.message : error);
				return Promise.resolve(null);
			}
		}

		/**
		 * POST a forced refresh (bypasses the host's TTL) and resolve with the
		 * snapshot the host returns, so the card repaints from the answer
		 * rather than re-reading a possibly stale list.
		 */
		function refreshCatalog() {
			if (typeof fetch !== "function") return Promise.resolve(null);
			try {
				return Promise.resolve(getJSON(REFRESH_URL, { method: "POST", headers: { accept: "application/json" } }))
					.then(function (response) { return response && response.ok ? response.json() : null; })
					.then(readSnapshot)
					.catch(function (error) {
						console.warn(TAG + " catalogue refresh failed:", error && error.message ? error.message : error);
						return null;
					});
			} catch (error) {
				console.warn(TAG + " catalogue refresh threw:", error && error.message ? error.message : error);
				return Promise.resolve(null);
			}
		}

		/**
		 * POST a manual probe run (the host asks every catalogue model, in
		 * order, whether it still answers) and resolve with the snapshot it
		 * returns.
		 *
		 * Distinct from refreshCatalog() on purpose: a FAILED probe must not
		 * clobber a perfectly good list, so a null here means "no answer", not
		 * "empty catalogue". The caller keeps what it is showing.
		 */
		function probeCatalog() {
			if (typeof fetch !== "function") return Promise.resolve(null);
			try {
				return Promise.resolve(getJSON(PROBE_URL, { method: "POST", headers: { accept: "application/json" } }))
					.then(function (response) { return response && response.ok ? response.json() : null; })
					.then(readSnapshot)
					.catch(function (error) {
						console.warn(TAG + " probe failed:", error && error.message ? error.message : error);
						return null;
					});
			} catch (error) {
				console.warn(TAG + " probe threw:", error && error.message ? error.message : error);
				return Promise.resolve(null);
			}
		}

		/**
		 * One progress reading, normalised. Null when the payload is not one.
		 *
		 * Shared by the GET and by the probe POST, which now answers as soon as
		 * the round is accepted and carries its own reading — two copies of this
		 * normaliser would be two places for the `removed`/`marker`/`targets`
		 * traps to reappear in.
		 */
		function readProgress(payload) {
			if (payload === null || typeof payload !== "object") return null;
			return {
				running: payload.running === true,
				total: typeof payload.total === "number" ? payload.total : 0,
				done: typeof payload.done === "number" ? payload.done : 0,
				current: typeof payload.current === "string" ? payload.current : null,
				results: payload.results !== null && typeof payload.results === "object" ? payload.results : {},
				// The round's scope. This normaliser copies field by
				// field, so anything the host starts sending that is
				// not listed here is dropped silently — the same trap
				// `removed` and `marker` walked into. A missing entry
				// leaves `targets` null, which the renderer reads as
				// "older host, assume everything is in scope".
				targets: Array.isArray(payload.targets)
					? payload.targets.filter((id) => typeof id === "string")
					: null,
				startedAt: typeof payload.startedAt === "number" ? payload.startedAt : 0,
			};
		}

		function loadProgress() {
			if (typeof fetch !== "function") return Promise.resolve(null);
			try {
				return Promise.resolve(getJSON(PROBE_URL, { method: "GET", headers: { accept: "application/json" } }))
					.then(function (response) { return response && response.ok ? response.json() : null; })
					.then(readProgress)
					.catch(function (error) {
						console.warn(TAG + " probe progress failed:", error && error.message ? error.message : error);
						return null;
					});
			} catch (error) {
				console.warn(TAG + " probe progress threw:", error && error.message ? error.message : error);
				return Promise.resolve(null);
			}
		}

		var ACCOUNT_REASONS = {
			expired: true,
			unusable: true,
			unauthorized: true,
			forbidden: true,
			ratelimited: true,
			network: true,
			timeout: true,
			invalid: true,
			model: true,
			http: true
		};

		var ACCOUNT_CHECK_STATUSES = { ok: true, quota: true, error: true };

		/** The host validates with node:net; re-check the shape before rendering JSON. */
		function readCheckIp(value) {
			if (typeof value !== "string") return null;
			var ip = value.trim();
			if (ip.length === 0 || ip.length > 45) return null;
			if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
				var octets = ip.split(".");
				for (var i = 0; i < octets.length; i++) {
					if (Number(octets[i]) > 255) return null;
				}
				return ip;
			}
			if (ip.indexOf(":") === -1 || !/^[0-9a-fA-F:.]+$/.test(ip) || typeof URL !== "function") return null;
			try {
				var parsed = new URL("http://[" + ip + "]/");
				return parsed.hostname !== "" ? ip : null;
			} catch (error) {
				return null;
			}
		}

		/**
		 * Normalize one live quota-check result. A malformed entry is dropped
		 * (the account simply has no check line), never rendered as a verdict.
		 */
		function readAccountCheck(payload) {
			if (payload === null || typeof payload !== "object") return null;
			if (typeof payload.status !== "string" || !hasOwnKey(ACCOUNT_CHECK_STATUSES, payload.status)) return null;
			var checkedAt = finiteNumber(payload.checkedAt);
			if (checkedAt === null || checkedAt <= 0) return null;
			var check = { status: payload.status, checkedAt: checkedAt };
			if (payload.status !== "ok" && typeof payload.reason === "string" && hasOwnKey(ACCOUNT_REASONS, payload.reason)) {
				check.reason = payload.reason;
			}
			var httpStatus = finiteNumber(payload.httpStatus);
			if (httpStatus !== null && httpStatus > 0) check.httpStatus = Math.floor(httpStatus);
			var ip = readCheckIp(payload.ip);
			if (ip !== null) check.ip = ip;
			return check;
		}

		var ACCOUNT_GO_WINDOWS = { rolling: true, weekly: true, monthly: true };

		function finiteNumber(value) {
			return typeof value === "number" && isFinite(value) ? value : null;
		}

		function readAccountUsage(payload) {
			var range = "30d";
			if (payload === null || typeof payload !== "object") {
				return { status: "unavailable", range: range, reason: "invalid" };
			}
			if (payload.status !== "ok") {
				var unavailable = { status: "unavailable", range: range };
				if (typeof payload.reason === "string" && hasOwnKey(ACCOUNT_REASONS, payload.reason)) {
					unavailable.reason = payload.reason;
				}
				var code = finiteNumber(payload.httpStatus);
				if (code !== null && code > 0) unavailable.httpStatus = Math.floor(code);
				return unavailable;
			}
			var amount = function (value) {
				var n = finiteNumber(value);
				return n === null || n < 0 ? 0 : n;
			};
			var inputTokens = amount(payload.inputTokens);
			var outputTokens = amount(payload.outputTokens);
			var cacheReadTokens = amount(payload.cacheReadTokens);
			var cacheWriteTokens = amount(payload.cacheWriteTokens);
			var total = finiteNumber(payload.totalTokens);
			var savedUsage = finiteNumber(payload.savedUsd);
			var unpricedUsage = finiteNumber(payload.unpricedTokens);
			var usage = {
				status: "ok",
				range: range,
				requests: amount(payload.requests),
				inputTokens: inputTokens,
				outputTokens: outputTokens,
				cacheReadTokens: cacheReadTokens,
				cacheWriteTokens: cacheWriteTokens,
				totalTokens: total === null || total < 0 ? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens : total,
				costUsd: amount(payload.costUsd)
			};
			if (savedUsage !== null && savedUsage >= 0) usage.savedUsd = savedUsage;
			if (unpricedUsage !== null && unpricedUsage >= 0) usage.unpricedTokens = unpricedUsage;
			return usage;
		}

		function readAccountDaily(payload) {
			if (payload === null || typeof payload !== "object") {
				return { status: "unavailable", day: "", reason: "invalid" };
			}
			var day = typeof payload.day === "string" ? payload.day : "";
			if (payload.status !== "ok") {
				var unavailable = { status: "unavailable", day: day };
				if (typeof payload.reason === "string" && hasOwnKey(ACCOUNT_REASONS, payload.reason)) {
					unavailable.reason = payload.reason;
				}
				var code = finiteNumber(payload.httpStatus);
				if (code !== null && code > 0) unavailable.httpStatus = Math.floor(code);
				return unavailable;
			}
			if (day === "") {
				return { status: "unavailable", day: "", reason: "invalid" };
			}
			var amount = function (value) {
				var n = finiteNumber(value);
				return n === null || n < 0 ? 0 : n;
			};
			var inputTokens = amount(payload.inputTokens);
			var outputTokens = amount(payload.outputTokens);
			var cacheReadTokens = amount(payload.cacheReadTokens);
			var cacheWriteTokens = amount(payload.cacheWriteTokens);
			var total = finiteNumber(payload.totalTokens);
			var savedDaily = finiteNumber(payload.savedUsd);
			var unpricedDaily = finiteNumber(payload.unpricedTokens);
			var daily = {
				status: "ok",
				day: day,
				requests: amount(payload.requests),
				inputTokens: inputTokens,
				outputTokens: outputTokens,
				cacheReadTokens: cacheReadTokens,
				cacheWriteTokens: cacheWriteTokens,
				totalTokens: total === null || total < 0 ? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens : total,
				costUsd: amount(payload.costUsd)
			};
			if (savedDaily !== null && savedDaily >= 0) daily.savedUsd = savedDaily;
			if (unpricedDaily !== null && unpricedDaily >= 0) daily.unpricedTokens = unpricedDaily;
			return daily;
		}

		function readAccountQuota(payload) {
			if (payload === null || typeof payload !== "object") {
				return { status: "unavailable", meters: [], reason: "invalid" };
			}
			var meters = [];
			if (Array.isArray(payload.meters)) {
				for (var i = 0; i < payload.meters.length; i++) {
					var raw = payload.meters[i];
					if (raw === null || typeof raw !== "object") continue;
					if (raw.kind === "budget") {
						var used = finiteNumber(raw.usedUsd);
						var limit = finiteNumber(raw.limitUsd);
						var budgetPercent = finiteNumber(raw.percent);
						if (used === null || limit === null || budgetPercent === null || used < 0 || limit < 0) continue;
						var budget = { kind: "budget", usedUsd: used, limitUsd: limit, percent: budgetPercent };
						if (typeof raw.ruleID === "string" && raw.ruleID !== "") budget.ruleID = raw.ruleID;
						var budgetReset = finiteNumber(raw.resetsAt);
						if (budgetReset !== null && budgetReset > 0) budget.resetsAt = budgetReset;
						meters.push(budget);
					} else if (raw.kind === "go" && typeof raw.window === "string" && hasOwnKey(ACCOUNT_GO_WINDOWS, raw.window)) {
						var percent = finiteNumber(raw.percent);
						if (percent === null) continue;
						var go = { kind: "go", window: raw.window, percent: Math.max(0, Math.min(100, percent)) };
						if (typeof raw.status === "string" && raw.status !== "") go.status = raw.status;
						var goReset = finiteNumber(raw.resetsAt);
						if (goReset !== null && goReset > 0) go.resetsAt = goReset;
						meters.push(go);
					}
				}
			}
			if (payload.status === "meters" && meters.length > 0) {
				return { status: "meters", meters: meters };
			}
			if (payload.status === "none") {
				return { status: "none", meters: [] };
			}
			var unavailable = { status: "unavailable", meters: [] };
			if (typeof payload.reason === "string" && hasOwnKey(ACCOUNT_REASONS, payload.reason)) {
				unavailable.reason = payload.reason;
			}
			var code = finiteNumber(payload.httpStatus);
			if (code !== null && code > 0) unavailable.httpStatus = Math.floor(code);
			return unavailable;
		}

		/**
		 * Normalize the account usage snapshot. Like readSnapshot, a malformed
		 * body is a rendered failure state, never an exception; token values are
		 * not part of the payload and are never read here.
		 */
		function readAccounts(payload) {
			if (payload === null || typeof payload !== "object" || !Array.isArray(payload.accounts)) return null;
			var accounts = [];
			for (var i = 0; i < payload.accounts.length; i++) {
				var raw = payload.accounts[i];
				if (raw === null || typeof raw !== "object") continue;
				if (typeof raw.id !== "string" || raw.id === "") continue;
				var account = {
					id: raw.id,
					active: raw.active === true,
					expired: raw.expired === true,
					usable: raw.usable === true,
					usage: readAccountUsage(raw.usage),
					daily: raw.daily === undefined ? null : readAccountDaily(raw.daily),
					quota: readAccountQuota(raw.quota)
				};
				if (typeof raw.email === "string" && raw.email !== "") account.email = raw.email;
				if (typeof raw.accountID === "string" && raw.accountID !== "") account.accountID = raw.accountID;
				var expires = finiteNumber(raw.expires);
				if (expires !== null && expires > 0) account.expires = expires;
				var check = raw.check === undefined || raw.check === null ? null : readAccountCheck(raw.check);
				if (check !== null) account.check = check;
				accounts.push(account);
			}
			var stringOrNull = function (value) {
				return typeof value === "string" && value !== "" ? value : null;
			};
			var fetchedAt = finiteNumber(payload.fetchedAt);
			return {
				accounts: accounts,
				selectedAccountId: typeof payload.selectedAccountId === "string" ? payload.selectedAccountId.trim() : "",
				activeAccountId: stringOrNull(payload.activeAccountId),
				effectiveAccountId: stringOrNull(payload.effectiveAccountId),
				useOpenCodeAccount: payload.useOpenCodeAccount !== false,
				range: typeof payload.range === "string" && payload.range !== "" ? payload.range : "30d",
				fetchedAt: fetchedAt === null || fetchedAt < 0 ? 0 : fetchedAt
			};
		}

		/** GET the account usage/quota snapshot. Resolves null on any failure. */
		function loadAccounts() {
			if (typeof fetch !== "function") return Promise.resolve(null);
			try {
				return Promise.resolve(getJSON(ACCOUNTS_URL, { headers: { accept: "application/json" } }))
					.then(function (response) { return response && response.ok ? response.json() : null; })
					.then(readAccounts)
					.catch(function (error) {
						console.warn(TAG + " account read failed:", error && error.message ? error.message : error);
						return null;
					});
			} catch (error) {
				console.warn(TAG + " account read threw:", error && error.message ? error.message : error);
				return Promise.resolve(null);
			}
		}

		/** POST a forced usage/quota refresh and resolve with the new snapshot. */
		function refreshAccountsData() {
			if (typeof fetch !== "function") return Promise.resolve(null);
			try {
				return Promise.resolve(getJSON(ACCOUNTS_URL, { method: "POST", headers: { accept: "application/json" } }))
					.then(function (response) { return response && response.ok ? response.json() : null; })
					.then(readAccounts)
					.catch(function (error) {
						console.warn(TAG + " account refresh failed:", error && error.message ? error.message : error);
						return null;
					});
			} catch (error) {
				console.warn(TAG + " account refresh threw:", error && error.message ? error.message : error);
				return Promise.resolve(null);
			}
		}

		/**
		 * Normalize the plugin's own settings read. `available` is the host's
		 * explicit promise that the two volatile fields can be written here;
		 * older hosts and hosts without the settings service answer false, and
		 * the card stays read-only instead of offering dead controls.
		 */
		function readSettings(payload) {
			if (payload === null || typeof payload !== "object" || payload.available !== true) return null;
			var names = function (value) {
				if (!Array.isArray(value)) return [];
				var out = [];
				for (var i = 0; i < value.length; i++) {
					if (typeof value[i] !== "string") continue;
					var entry = value[i].trim();
					if (entry !== "" && out.indexOf(entry) === -1) out.push(entry);
				}
				return out;
			};
			return {
				hiddenModels: names(payload.hiddenModels),
				openCodeAccountId: typeof payload.openCodeAccountId === "string" ? payload.openCodeAccountId.trim() : ""
			};
		}

		/** GET the two plugin settings the card edits. Resolves null on failure. */
		function loadSettings() {
			if (typeof fetch !== "function") return Promise.resolve(null);
			try {
				return Promise.resolve(getJSON(SETTINGS_URL, { headers: { accept: "application/json" } }))
					.then(function (response) { return response && response.ok ? response.json() : null; })
					.then(readSettings)
					.catch(function (error) {
						console.warn(TAG + " settings read failed:", error && error.message ? error.message : error);
						return null;
					});
			} catch (error) {
				console.warn(TAG + " settings read threw:", error && error.message ? error.message : error);
				return Promise.resolve(null);
			}
		}

		/**
		 * POST one settings patch through the plugin's own route. This is the
		 * fallback for connections where configForms never becomes ready (the
		 * remote settings RPC is privileged and relay refuses it for address
		 * grants). Resolves the fresh settings snapshot, or null on failure.
		 */
		function writeSettings(patch) {
			if (typeof fetch !== "function") return Promise.resolve(null);
			try {
				return Promise.resolve(getJSON(SETTINGS_URL, {
					method: "POST",
					headers: { accept: "application/json", "content-type": "application/json" },
					body: JSON.stringify(patch)
				}))
					.then(function (response) { return response && response.ok ? response.json() : null; })
					.then(readSettings)
					.catch(function (error) {
						console.warn(TAG + " settings write failed:", error && error.message ? error.message : error);
						return null;
					});
			} catch (error) {
				console.warn(TAG + " settings write threw:", error && error.message ? error.message : error);
				return Promise.resolve(null);
			}
		}

		/**
		 * POST the explicit per-account quota check. Each usable account receives
		 * one minimal inference request, so this call gets a longer deadline than
		 * the read-only snapshot requests.
		 */
		var CHECK_TIMEOUT_MS = 60000;
		function checkAccountsQuota() {
			if (typeof fetch !== "function") return Promise.resolve(null);
			try {
				return Promise.resolve(getJSON(CHECK_URL, { method: "POST", headers: { accept: "application/json" } }, CHECK_TIMEOUT_MS))
					.then(function (response) { return response && response.ok ? response.json() : null; })
					.then(readAccounts)
					.catch(function (error) {
						console.warn(TAG + " account check failed:", error && error.message ? error.message : error);
						return null;
					});
			} catch (error) {
				console.warn(TAG + " account check threw:", error && error.message ? error.message : error);
				return Promise.resolve(null);
			}
		}

		function formatCount(value) {
			var n = finiteNumber(value);
			if (n === null) return "";
			return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
		}

		function formatUsd(value) {
			var n = finiteNumber(value);
			if (n === null) return "";
			if (n === 0) return "$0";
			var fixed = Math.abs(n) >= 0.01 ? n.toFixed(2) : n.toFixed(6);
			return "$" + fixed.replace(/(\.[0-9]*?)0+$/, "$1").replace(/\.$/, "");
		}

		function accountIssueText(t, issue) {
			var parts = [];
			if (issue && typeof issue.reason === "string" && hasOwnKey(ACCOUNT_REASONS, issue.reason)) {
				parts.push(t("accounts.issue." + issue.reason));
			}
			if (issue && finiteNumber(issue.httpStatus) !== null && issue.httpStatus > 0) {
				parts.push("HTTP " + String(Math.floor(issue.httpStatus)));
			}
			return parts.join(" · ");
		}

		/**
		 * Human wording for a probe failure. `code` is the machine half the
		 * host sends; the card owns the sentence, so a Chinese diagnostic
		 * never has to ship to an English reader. An unrecognized code falls
		 * back to the plain "failed" rather than a blank badge.
		 */
		var FAILURE_WORDS = {
			"dead": "reason.dead",
			"not-listed": "reason.notlisted",
			"timeout": "reason.timeout",
			"transport": "reason.transport",
			"anon-gated": "reason.anongated",
			"unresolved-429": "reason.unresolved429",
			"quota-exhausted": "reason.quota",
			"bad-key": "reason.badkey",
			"unknown": "reason.unknown",
			"error": "reason.error"
		};

		/** Failure codes whose model also leaves the list, so its row — and
		    therefore its badge — cannot be read afterwards. Each needs to be
		    named in the report instead. */
		var GONE_CODES = { "dead": true, "not-listed": true };

		/**
		 * Failure codes that say nothing about the model. The tier refused, the
		 * quota was gone, or the key was rejected — the same answer every
		 * channel would have given. Painting these red on a row reads as "this
		 * model is bad" when the round actually learned nothing about it, which
		 * is exactly how a working model ends up wearing a failure badge.
		 */
		var CALLER_CODES = { "anon-gated": true, "unresolved-429": true, "quota-exhausted": true, "bad-key": true };

		function failureText(t, result) {
			var key = typeof result.code === "string" && hasOwnKey(FAILURE_WORDS, result.code)
				? FAILURE_WORDS[result.code]
				: "probing.failed";
			return t(key);
		}

		/**
		 * Whether a gone-code verdict is what took the model out of the list in
		 * THIS round.
		 *
		 * A model already judged dead was removed by an earlier round; re-asking
		 * it and re-confirming the answer changes nothing, and counting that as a
		 * removal reports a change the round never made — the reader is told a
		 * model disappeared just now, when it disappeared hours ago. The
		 * backend says which it was; a result with no `removed` field comes from
		 * a backend that does not, and is read as a removal, which is exactly
		 * what that backend's own panel did.
		 */
		function isFreshRemoval(entry) {
			return GONE_CODES[entry.code] === true && entry.removed !== false;
		}

		/**
		 * Which of the three anonymous-gate markers the upstream body carried.
		 * `anon-gated` folds them together on purpose — none of them is a verdict
		 * about the model — but they are three different upstream conditions, and
		 * a reader who only sees "匿名层被拒" cannot tell an exhausted tier from a
		 * header the request failed to carry. The body is the only place that
		 * fact exists, so the round carries it here.
		 */
		var GATE_MARKERS = {
			"FreeTierError": "marker.freetier",
			"MissingSessionID": "marker.nosession",
			"opencode-only": "marker.opencodeonly"
		};

		/**
		 * The one-line reason under a red badge, in full: word, the HTTP status
		 * when one arrived, which gate marker answered when one did, and — for
		 * the codes that are really a condition of the account rather than the
		 * model — the advice the reader needs.
		 */
		function failureDetail(t, result) {
			var parts = [failureText(t, result)];
			if (typeof result.http === "number" && result.http > 0) parts.push("HTTP " + result.http);
			if (typeof result.marker === "string" && hasOwnKey(GATE_MARKERS, result.marker)) {
				parts.push(t(GATE_MARKERS[result.marker]));
			}
			if (result.code === "anon-gated") parts.push(t("advice.anongated"));
			else if (result.code === "unresolved-429") parts.push(t("advice.unresolved429"));
			else if (result.code === "quota-exhausted") parts.push(t("advice.quota"));
			else if (result.code === "bad-key") parts.push(t("advice.badkey"));
			return parts.join(" · ");
		}

		// ── models card (module-level component) ──────────────────────────────

		/**
		 * The detail-page card. t arrives from LocaleLive; scope arrives as a
		 * PLAIN prop from the inject factory. Snapshots are read per render;
		 * each write bumps a local tick so the card re-reads without an
		 * external-store hook adapter.
		 *
		 * `catalog` is tri-state on purpose: undefined = still loading, null =
		 * the host did not answer (the toolbar's refresh doubles as a retry),
		 * object = a snapshot whose `visible` rows are exactly what the picker
		 * can select.
		 */
		function ModelsCard(props) {
			var t = typeof props.t === "function" ? props.t : function (key) { return key; };
			var scope = props.scope;

			var tickState = useState(0);
			var tick = tickState[0];
			var bumpTick = tickState[1];
			void tick;

			var errorState = useState("");
			var error = errorState[0];
			var setError = errorState[1];

			var catalogState = useState(undefined);
			var catalog = catalogState[0];
			var setCatalog = catalogState[1];

			var busyState = useState(false);
			var busy = busyState[0];
			var setBusy = busyState[1];

			/* The probe keeps its OWN busy flag and its OWN error line: it is a
			   different action from a catalogue refresh, and a failed probe must
			   leave the rendered list exactly as it was. */
			var probingState = useState(false);
			var probing = probingState[0];
			var setProbing = probingState[1];

			var probeErrorState = useState("");
			var probeError = probeErrorState[0];
			var setProbeError = probeErrorState[1];

			/* Live round progress, polled while the probe POST is in flight.
			   Null means "no reading yet" — the pill and the row badges only
			   render once the first poll lands. */
			var progressState = useState(null);
			var progress = progressState[0];
			var setProgress = progressState[1];

			/* Local OpenCode account picker + read-only usage/quota snapshot.
			   undefined = loading, null = the host did not answer, object =
			   normalised snapshot. Selection itself lives in this plugin's
			   config row (openCodeAccountId), never in OpenCode's database. */
			var accountsState = useState(undefined);
			var accountSnapshot = accountsState[0];
			var setAccountSnapshot = accountsState[1];

			var accountsBusyState = useState(false);
			var accountsBusy = accountsBusyState[0];
			var setAccountsBusy = accountsBusyState[1];

			var accountErrorState = useState("");
			var accountError = accountErrorState[0];
			var setAccountError = accountErrorState[1];

			/* Live quota check: its own busy flag because it spends one tiny
			   inference request per account and must not be confused with the
			   read-only usage refresh. */
			var checkBusyState = useState(false);
			var checkBusy = checkBusyState[0];
			var setCheckBusy = checkBusyState[1];

			/* The plugin's own settings fallback: undefined = still reading,
			   null = unavailable, object = { hiddenModels, openCodeAccountId }.
			   It exists so a connection that cannot use configForms (relay
			   address grant) still gets live switches and account selection. */
			var hostSettingsState = useState(undefined);
			var hostSettings = hostSettingsState[0];
			var setHostSettings = hostSettingsState[1];

			useEffect(function () {
				if (scope === undefined || scope === null || typeof scope.subscribe !== "function") return undefined;
				var unsubscribe = scope.subscribe(function () { bumpTick(function (n) { return n + 1; }); });
				return typeof unsubscribe === "function" ? unsubscribe : undefined;
			}, []);

			useEffect(function () {
				var cancelled = false;
				loadCatalog().then(function (snapshot) { if (!cancelled) setCatalog(snapshot); });
				// Adopt the last round on mount: a finished one is the report
				// the reader has not seen yet, and a live one means a round is
				// running that this card should follow rather than ignore.
				loadProgress().then(function (reading) {
					if (cancelled || reading === null) return;
					adopt(reading);
				});
				return function () { cancelled = true; pollRef.current.active = false; stopPolling(); };
			}, []);

			useEffect(function () {
				var cancelled = false;
				loadAccounts().then(function (next) {
					if (!cancelled) setAccountSnapshot(next);
				});
				return function () { cancelled = true; };
			}, []);

			useEffect(function () {
				var cancelled = false;
				loadSettings().then(function (next) {
					if (!cancelled) setHostSettings(next);
				});
				return function () { cancelled = true; };
			}, []);

			function selectAccount(id) {
				setAccountError("");
				var live = { status: "unavailable" };
				try {
					if (scope && typeof scope.getSnapshot === "function") live = scope.getSnapshot();
				} catch (error_) { /* keep unavailable */ }
				if (live.status === "ready" && scope && typeof scope.set === "function") {
					try {
						Promise.resolve(scope.set("openCodeAccountId", id)).then(
							function (accepted) {
								bumpTick(function (n) { return n + 1; });
								if (accepted !== true) {
									setAccountError(t("accounts.writeFailed"));
									return;
								}
								loadAccounts().then(function (next) {
									if (next !== null) setAccountSnapshot(next);
								});
							},
							function () {
								bumpTick(function (n) { return n + 1; });
								setAccountError(t("accounts.writeFailed"));
							}
						);
					} catch (error) {
						bumpTick(function (n) { return n + 1; });
						setAccountError(t("accounts.writeFailed"));
					}
					return;
				}
				if (hostSettings !== null && hostSettings !== undefined) {
					writeSettings({ openCodeAccountId: id }).then(function (next) {
						bumpTick(function (n) { return n + 1; });
						if (next === null) {
							setAccountError(t("accounts.writeFailed"));
							return;
						}
						setHostSettings(next);
						loadAccounts().then(function (accountsNext) {
							if (accountsNext !== null) setAccountSnapshot(accountsNext);
						});
					});
					return;
				}
				setAccountError(t("accounts.writeFailed"));
			}

			function refreshAccounts() {
				if (accountsBusy) return;
				setAccountError("");
				setAccountsBusy(true);
				refreshAccountsData().then(function (next) {
					setAccountsBusy(false);
					if (next === null) {
						setAccountError(t("accounts.refreshFailed"));
						return;
					}
					setAccountSnapshot(next);
				});
			}

			function checkAccounts() {
				if (checkBusy) return;
				setAccountError("");
				setCheckBusy(true);
				checkAccountsQuota().then(function (next) {
					setCheckBusy(false);
					if (next === null) {
						setAccountError(t("accounts.checkFailed"));
						return;
					}
					setAccountSnapshot(next);
				});
			}

			function refresh() {
				if (busy) return;
				setBusy(true);
				refreshCatalog().then(function (snapshot) {
					setCatalog(snapshot);
					setBusy(false);
				});
			}

			/* A null answer means the host did not answer, NOT an empty
			   catalogue: keep the rows on screen and offer the retry.
			   While the POST is in flight the progress endpoint is polled, so
			   the pill and the per-row badges track the round live. When the
			   POST answers, polling stops but the LAST reading is kept: the
			   finished round's tally and per-row reasons stay on screen (with
			   the capability badges back beside them) until the next round
			   replaces them. Wiping the reading here is what made a finished
			   probe look like nothing ever happened. */
			var PROGRESS_POLL_MS = 800;
			/* How long a requested round may stay unpublished before the card stops
			   believing it. The gate is one cheap GET; anything past this is a backend
			   that is not going to start, and holding the poll open on it would leave
			   the button busy for ever. */
			var AWAIT_GRACE_MS = 30_000;
			var pollRef = React.useRef({
				timer: null,
				active: false,
				awaiting: false,
				since: 0,
				/* The most recent reading adopted, and the `startedAt` of the round that
					   was on screen when a round was REQUESTED. Every round is stamped, so
					   the second is what separates "the round I asked for is not out yet"
					   from "it just finished". */
				last: null,
				saw: null,
			});
			/* Whether the card is following a round, as a mutable flag rather
			   than the `probing` state. The poll timer outlives the render that
			   created it, and that render's `probing` is still the value from
			   BEFORE the click — so guarding on it killed the chain after one
			   tick and the live progress never appeared, leaving only the final
			   report the POST reads back. Same lesson as pollTimer: the timer
			   must not close over render state. */
			// Read through the ref, never the render-scope copy. See pollRef.
			/* A manual round is in flight and the poll chain is responsible for
			   closing it. Separate from `pollActive` because a pre-round reading
			   (`running: false` before the round has started) must not be read as
			   its end. */
			// Read through the ref, never the render-scope copy. See pollRef.

			function stopPolling() {
				var timer = pollRef.current.timer;
			if (timer !== null && typeof clearTimeout === "function") {
					try { clearTimeout(timer); } catch (error_) { /* best effort */ }
				}
				pollRef.current.timer = null;
			}

			function startPolling(reading) {
				if (reading !== null) setProgress(reading);
				if (typeof setTimeout !== "function") return;
				stopPolling();
				pollRef.current.timer = setTimeout(function () {
					pollRef.current.timer = null;
					if (!pollRef.current.active) return;
					loadProgress().then(function (next) {
						/* A real reading goes through `adopt`, which is what
						   decides whether the round is over. Routing it back to
						   `startPolling` instead would keep the pill moving but
						   never let anything see the end — the chain would poll a
						   finished round forever and the busy button would outlive
						   it. A FAILED read is not a reading, so it re-arms and
						   tries again rather than ending the chain. */
						if (next === null) {
							startPolling(null);
							return;
						}
						adopt(next);
					});
				}, PROGRESS_POLL_MS);
			}

			/* Adopt a reading: a live one starts/keeps the poll, a finished one
			   is retained as the resting report. `running: false` with results
			   is a completed round, not an absence of one.

			   The finished branch is also where a MANUAL round closes, because
			   the POST no longer waits for it — it answers while the round is
			   still starting, so the poll chain is the only thing that can
			   observe the end. Without this the busy button would outlive the
			   round and the card would keep showing the previous verdict. */
			function adopt(reading) {
				if (reading === null) return;
				pollRef.current.last = reading;
				setProgress(reading);
				if (reading.running === true) {
					pollRef.current.active = true;
					startPolling(reading);
					return;
				}
				// Whether this card was WATCHING this round, or is only looking
				// at a report that was already on disk when the page opened.
				var followed = pollRef.current.active;
				/* A finished reading while we are STILL waiting for the round this
					   card asked for is not that round finishing. The backend publishes
					   `running: true` only after the Zen catalogue gate answers, and that
					   gate costs one cheap GET — so a round slower than the poll interval
					   hands us the PREVIOUS round's report, which reads as complete.
					   Consuming `awaiting` there ended the chain one tick early: the
					   button came back, the panel settled, and the round that really did
					   start was never seen. Keep waiting — bounded, so
					   a backend that never starts the round cannot hold the poll open. */
				if (
					pollRef.current.awaiting &&
					/* `startedAt` is what says whether this finished report IS the round
						   asked for. A finished reading whose stamp still matches the one on
						   screen when the button was pressed is the PREVIOUS round — ours has
						   not been published yet. Without an identity the two are
						   indistinguishable, and consuming `awaiting` on the earlier one is
						   what ended the chain a tick early. */
					reading.startedAt === pollRef.current.saw &&
					Date.now() - pollRef.current.since < AWAIT_GRACE_MS
				) {
					/* `null`, deliberately: re-arming with the previous round's report
						   would paint a finished report under a busy button, which is the
						   confusion this branch exists to avoid. The click already cleared the
						   progress area; the real reading repaints it when it arrives. */
					startPolling(null);
					return;
				}
				pollRef.current.active = false;
				stopPolling();
				if (pollRef.current.awaiting) {
					pollRef.current.awaiting = false;
					setProbing(false);
				}
				if (!followed) return;
				// Either kind of round this card WATCHED may have removed a
				// model, and either kind leaves the rest of the card stale —
				// the last probed time, the inconclusive notice. The automatic
				// round reloaded only when a click had awaited it, so a card
				// left open across one kept a 1970 timestamp and stale
				// wording until it was reopened. `followed`
				// is what separates "this round finished while I was
				// watching" from "this report was already on disk" — the
				// latter must not spend a request on every page open.
				loadCatalog().then(function (next) {
					if (next !== null) setCatalog(next);
				});
			}

			function probe() {
				if (probing) return;
				setProbeError("");
				setProbing(true);
				// Clear the previous round's report: this one replaces it.
				setProgress(null);
				pollRef.current.active = true;
				pollRef.current.awaiting = true;
				pollRef.current.since = Date.now();
				pollRef.current.saw =
					pollRef.current.last === null ? null : pollRef.current.last.startedAt;
				loadProgress().then(function (reading) {
					/* A reading can already be finished — the round may not have
					   started yet when this first poll lands, and the host answers
					   `running: false` until it does. That is the PRE-round state,
					   not a completed round, so it must not be read as the end of
					   this one. The POST returning successfully is what confirms the
					   round exists; until then the poll simply keeps going. */
					if (reading === null || reading.running === true) {
						adopt(reading);
						return;
					}
					if (pollRef.current.awaiting) {
						pollRef.current.active = true;
						/* The same identity test `adopt()` makes. A finished reading that
							   still carries the stamp of the round that was on screen when
							   the button was pressed is the PREVIOUS one: ours has not been
							   published yet, and repainting it would present that round's
							   report as this one's result. */
						if (reading.startedAt === pollRef.current.saw) startPolling(null);
						else adopt(reading);
					} else {
						adopt(reading);
					}
				});
				/* The POST answers as soon as the round is ACCEPTED, so it is no
				   longer the signal that the round ended — `adopt()` is. Stopping
				   on the POST instead would cut the chain one tick after the click
				   and freeze the progress area mid-round, which is the exact bug
				   the note above `pollActive` records. */
				probeCatalog().then(function (snapshot) {
					if (snapshot !== null) setCatalog(snapshot);
					else {
						/* The round may still be running, so the poll is left alone
						   and the busy state stands. Only a start that never took
						   can be called a failure. */
						if (pollRef.current.active) return;
						pollRef.current.awaiting = false;
						stopPolling();
						setProbeError(t("probeFailed"));
						setProbing(false);
					}
				});
			}

			var snap = { status: "unavailable" };
			try {
				if (scope && typeof scope.getSnapshot === "function") snap = scope.getSnapshot();
			} catch (error_) { /* keep unavailable */ }

			/* A missing or unready settings scope must not hide the panel.
			   dsh-relay address grants are authenticated but not privileged, so
			   settings/describe is refused and configForms never becomes ready.
			   The plugin's own settings route is the fallback: it reads and
			   writes the same two volatile fields locally in the host, so the
			   switches and account picker stay live on that connection too. */
			var scopeReady = snap.status === "ready";
			var scopeWritable = scopeReady && scope !== null && scope !== undefined && typeof scope.set === "function";
			var hostWritable = hostSettings !== null && hostSettings !== undefined;
			var writable = scopeWritable || hostWritable;
			var value = scopeReady && snap.value ? snap.value : {};
			var stored = scopeReady && Array.isArray(value.hiddenModels)
				? value.hiddenModels
				: (hostWritable && Array.isArray(hostSettings.hiddenModels) ? hostSettings.hiddenModels : []);
			var hidden = {};
			for (var i = 0; i < stored.length; i++) {
				if (typeof stored[i] === "string" && stored[i] !== "") hidden[stored[i]] = true;
			}

			function writeHidden(next) {
				setError("");
				if (scopeWritable) {
					try {
						return Promise.resolve(scope.set("hiddenModels", next)).then(
							function (accepted) {
								bumpTick(function (n) { return n + 1; });
								if (accepted !== true) setError(t("error"));
								return accepted === true;
							},
							function (err) {
								bumpTick(function (n) { return n + 1; });
								setError(t("error") + ": " + (err && err.message ? err.message : String(err)));
								return false;
							}
						);
					} catch (err) {
						bumpTick(function (n) { return n + 1; });
						setError(t("error") + ": " + (err && err.message ? err.message : String(err)));
						return Promise.resolve(false);
					}
				}
				if (hostWritable) {
					return writeSettings({ hiddenModels: next }).then(function (saved) {
						bumpTick(function (n) { return n + 1; });
						if (saved === null) {
							setError(t("error"));
							return false;
						}
						setHostSettings(saved);
						return true;
					});
				}
				setError(t("error"));
				return Promise.resolve(false);
			}

			/* Read-modify-write on the FRESH snapshot: unknown/stale ids ride
			   along untouched, so a model that returns stays hidden. */
			function toggle(id) {
				var fresh = { status: "unavailable" };
				try {
					if (scope && typeof scope.getSnapshot === "function") fresh = scope.getSnapshot();
				} catch (error_) { /* fall through to the rendered snapshot */ }
				var base = (scopeReady && fresh.status === "ready" && fresh.value && Array.isArray(fresh.value.hiddenModels))
					? fresh.value.hiddenModels
					: (hostWritable && Array.isArray(hostSettings.hiddenModels) ? hostSettings.hiddenModels : stored);
				var seen = {};
				var next = [];
				for (var k = 0; k < base.length; k++) {
					var entry = typeof base[k] === "string" ? base[k].trim() : "";
					if (entry === "" || entry === id || hasOwnKey(seen, entry)) continue;
					seen[entry] = true;
					next.push(entry);
				}
				if (!hasOwnKey(hidden, id)) {
					next.push(id);
					seen[id] = true;
				}
				return writeHidden(next);
			}

			var Chevron = icon("IconChevronDownOutline14");
			void Chevron;

			var visible = catalog !== undefined && catalog !== null ? catalog.visible : [];
			var cards = catalog !== undefined && catalog !== null && catalog.cards !== undefined ? catalog.cards : {};

			/* One row per visible id. At rest: mono id, capability badges, status
			   word, iOS-style switch. While a round is running, the capability
			   badges step aside for the probe badge — green "✓ 142ms", red
			   "探测失败", blue spinner "探测中...", grey "等待中" — and the
			   active row highlights while queued rows dim, per the approved
			   mock. Badge data comes from the host's `models` array; a row
			   whose card is missing renders bare rather than failing — the
			   toggle is the contract, badges are decoration. */
			/* A reading is LIVE while a round runs and RETAINED once it has.
			   Either way the per-row outcome rides on the row. The capability
			   badges stay on screen throughout: a round used to take them away
			   and hand them back at the end, so every row lost its identity
			   exactly while the reader was waiting to find out what it was —
			   and the row came back looking different for reasons that had
			   nothing to do with the model. The probe badge is additive, so
			   nothing competes for space. `live` additionally means: animate,
			   highlight the in-flight row, dim the queue. */
			var hasReading = progress !== null && progress.total > 0;
			var live = progress !== null && progress.running === true;
			var liveResults = hasReading ? progress.results : {};
			var liveCurrent = live ? progress.current : null;
			/* The round's own scope. A round asks only about the models the
			   user has switched ON, so "no result yet" is two different things:
			   queued, or never in this round. Only the server knows which — the
			   panel used to call every untouched row "waiting", which promises
			   the round will reach a model it never intended to ask about. */
			var liveTargets = hasReading && Array.isArray(progress.targets) ? progress.targets : null;

			/* Shown models first, then the hidden ones — each group keeping the
			   order the catalogue already gave them, which is alphabetical
			   (see catalog.ts `byId`). Partitioning rather than sorting again
			   keeps one owner for the order: the list arrives sorted, and the
			   card only decides what comes first. A user reading this panel is
			   looking for "what can I use", so what they can use leads. */
			var ordered = visible.filter(function (id) { return !hasOwnKey(hidden, id); })
				.concat(visible.filter(function (id) { return hasOwnKey(hidden, id); }));
			var rows = ordered.map(function (id) {
				var shown = !hasOwnKey(hidden, id);
				var card = hasOwnKey(cards, id) ? cards[id] : null;
				var left = [E("span", { key: "id", className: "opf-id" }, id)];
				var rowClass = "opf-row";
				/* Capability badges describe the model and are always on
				   screen; the probe badge describes THIS round and sits after
				   them, because it is the thing the reader just asked for. */
				{
					if (card !== null && card.image === true) {
						left.push(E("span", { key: "vision", className: "opf-badge opf-badge-vision" },
							eyeIcon(),
							E("span", null, t("badge.vision"))));
					}
					if (card !== null && card.thinking !== null) {
						left.push(E("span", { key: "think", className: "opf-badge opf-badge-think" },
							starIcon(),
							E("span", null, t("badge.thinking") + " · " + levelLabel(card.thinking))));
					}
				}
				if (hasReading) {
					var verdict = hasOwnKey(liveResults, id) ? liveResults[id] : null;
					var covered = liveTargets === null || liveTargets.indexOf(id) !== -1;
					var status = verdict !== null && verdict.status === "ok" ? "ok"
						: verdict !== null ? "failed"
						: !covered ? "skipped"
						: live ? (id === liveCurrent ? "probing" : "waiting")
						: "unprobed";
					if (status === "ok") {
						var ms = typeof verdict.ms === "number" && isFinite(verdict.ms) ? Math.max(0, Math.round(verdict.ms)) : null;
						left.push(E("span", { key: "probe", className: "opf-probe opf-probe-ok" },
							checkIcon(),
							E("span", { className: "opf-probe-ms" }, ms === null ? "" : ms + "ms")));
					} else if (status === "failed") {
						if (CALLER_CODES[verdict.code] === true) {
							/* Grey, never red: the round learned nothing about
							   this model, so the row must not wear a failure.
							   The reason and the "not about the model" banner
							   below carry the story instead. */
							left.push(E("span", {
								key: "probe",
								className: "opf-probe opf-probe-wait",
								title: failureDetail(t, verdict)
							}, E("span", { className: "opf-waitdot" }),
								E("span", null, t("probing.unmeasured"))));
						} else {
							/* Red, but never mute: the badge names the reason and
							   the full story (status + what to do about it) rides
							   along as the tooltip, because a red dot that says
							   only "failed" is not a report. */
							left.push(E("span", {
								key: "probe",
								className: "opf-probe opf-probe-fail",
								title: failureDetail(t, verdict)
							}, crossIcon(), E("span", null, failureText(t, verdict))));
						}
					} else if (status === "probing") {
						rowClass += " opf-row-probing";
						left.push(E("span", { key: "probe", className: "opf-probe opf-probe-busy" },
							spinnerIcon(true),
							E("span", null, t("probing"))));
					} else if (status === "waiting") {
						rowClass += " opf-row-waiting";
						left.push(E("span", { key: "probe", className: "opf-probe opf-probe-wait" },
							E("span", { className: "opf-waitdot" }),
							E("span", null, t("probing.waiting"))));
					} else if (status === "skipped") {
						/* Outside the round's scope — the user has this model
						   switched off, so no request was spent on it and none
						   will be. It wears no probe badge at all: a row that
						   says nothing is the honest report, where "waiting"
						   would promise a round that will never reach it. */
					} else {
						/* In scope, but the round finished without asking — it was
						   already dead, or it arrived mid-round. Saying so
						   beats a row that quietly shows nothing. */
						left.push(E("span", { key: "probe", className: "opf-probe opf-probe-wait" },
							E("span", { className: "opf-waitdot" }),
							E("span", null, t("probing.unprobed"))));
					}
				}
				return E("label",
					{ key: id, className: rowClass },
					E("span", { className: "opf-main" }, left),
					E("span", { className: "opf-side" },
						E("span", { className: "opf-state" + (shown ? " on" : "") }, shown ? t("row.visible") : t("row.hidden")),
						E("span", { className: "opf-switch" },
							E("input", {
								type: "checkbox",
								checked: shown,
								disabled: !writable,
								onChange: function () { toggle(id); }
							}),
							E("span", { className: "opf-track" },
								E("span", { className: "opf-thumb" })))));
			});

			/* The list area has three honest states; none of them pretends the
			   catalogue is empty when it is merely unknown. */
			var listArea;
			if (catalog === undefined) {
				listArea = E("p", { className: "opf-note" }, t("loading"));
			} else if (catalog === null) {
				listArea = E("p", { className: "opf-error" }, t("loadFailed"));
			} else if (catalog.source === "none") {
				listArea = E("p", { className: "opf-note" }, t("notSynced"));
			} else if (rows.length === 0) {
				listArea = E("p", { className: "opf-note" }, t("empty"));
			} else {
				listArea = E("div", { className: "opf-list" }, rows);
			}

			/* Probe facts, each rendered only when the host actually reported
			   one. An older host omits them, and then none of this shows. The
			   timestamp sits top-right of the toolbar with a green dot, per
			   the approved mock — not in the body flow. */
			var untrustedNote = catalog !== undefined && catalog !== null && catalog.probeInconclusive === true
				? E("p", { className: "opf-note" }, t("probeUntrusted"))
				: null;

			var settingsNote = writable || (!scopeWritable && hostSettings === undefined)
				? null
				: E("p", { className: "opf-note opf-readonly" }, t("readOnly"));

			/* Entries whose price could not be read, when there are any. A count,
			   never a row: they are excluded precisely because nothing about
			   them can be vouched for. Rendered after the untrusted note because
			   both explain an absence, and the user is reading top-down. */
			var unclassifiedNote = null;
			if (catalog !== undefined && catalog !== null && catalog.unclassified > 0) {
				unclassifiedNote = E("p", { className: "opf-note" },
					t("unclassified") + " " + String(catalog.unclassified));
			}

			var stamp = null;
			// `0` is what a catalogue that has never been probed reports, and it is
				// not 1970: a round that has never run has no time. Rendering it put a
				// 1970 stamp and stale inconclusive wording on a card that simply had
				// not probed yet.
				if (catalog !== undefined && catalog !== null && typeof catalog.probedAt === "number" && catalog.probedAt > 0) {
				var stampText = stampOf(catalog.probedAt);
				if (stampText !== "") {
					stamp = E("p", { className: "opf-stamp" },
						E("span", { className: "opf-dot" }),
						E("span", null, t("probedAt") + " " + stampText));
				}
			}

			/* Footer legend: what the two badge colours mean. Static, so it
			   renders whenever the card does. */
			var legend = E("span", { className: "opf-legend" },
				E("span", { className: "opf-badge opf-badge-vision" }, eyeIcon(), E("span", null, t("legend.vision"))),
				E("span", { className: "opf-badge opf-badge-think" }, starIcon(), E("span", null, t("legend.thinking"))));

			/* Progress capsule. LIVE: pulsing dot, "正在探测", "done/total", mini
			   bar — per the mock. FINISHED: the same shape, tinted by the
			   outcome, carrying the tally so the round's result is still a
			   fact on screen instead of a flash that vanishes on completion.
			   Both sit next to the last-probe timestamp. */
			var capsule = null;
			var unmeasuredCount = 0;
			var unmeasuredWords = {};
			if (progress !== null && progress.total > 0) {
				if (progress.running === true) {
					var pct = Math.max(0, Math.min(100, Math.round((progress.done / progress.total) * 100)));
					capsule = E("span", { className: "opf-capsule" },
						E("span", { className: "opf-pingwrap" },
							E("span", { className: "opf-pingring" }),
							E("span", { className: "opf-pingdot" })),
						E("span", { className: "opf-capsulelabel" },
							t("probing.now"),
							" ",
							E("span", { className: "opf-count" }, progress.done + "/" + progress.total)),
						E("span", { className: "opf-bar" },
							E("span", { className: "opf-fill", style: { width: pct + "%" } })));
				} else {
					var okCount = 0;
					var badCount = 0;
					var goneCount = 0;
					var reconfirmedCount = 0;
					unmeasuredCount = 0;
					unmeasuredWords = {};
					for (var rid in liveResults) {
						if (!hasOwnKey(liveResults, rid)) continue;
						var entry = liveResults[rid];
						if (entry !== null && entry.status === "ok") {
							okCount += 1;
							continue;
						}
						// A refusal is not a model verdict, so it is not a
						// "failure" of anything but the round itself. Counting
						// it separately is what stops a gated window from
						// painting the whole list red.
						if (entry !== null && CALLER_CODES[entry.code] === true) {
							unmeasuredCount += 1;
							// The banner carries the gate marker too, not just the
							// folded code: the reader's next move depends on which
							// of the three upstream conditions answered, and this is
							// the one line that survives a page reload.
							var refusedLabel = failureText(t, entry);
							if (typeof entry.marker === "string" && hasOwnKey(GATE_MARKERS, entry.marker)) {
								refusedLabel += "（" + t(GATE_MARKERS[entry.marker]) + "）";
							}
							unmeasuredWords[refusedLabel] = true;
							continue;
						}
						badCount += 1;
						// `dead` and `not-listed` both REMOVE the row, so their
						// badges can never be read afterwards. Counting them
						// separately is what lets the report say "3 failed, 2 of
						// them gone" instead of quietly losing two — and keeping
						// the re-confirmed ones apart is what stops an old verdict
						// from being announced as a removal that just happened.
						if (entry !== null && GONE_CODES[entry.code] === true) {
							if (isFreshRemoval(entry)) goneCount += 1;
							else reconfirmedCount += 1;
						}
					}
					// A dead model is gone from `visible`, so its row cannot
					// speak for itself. Naming the count here is what keeps a
					// disappearance from looking like a bug.
					capsule = E("span", { className: "opf-capsule" + (badCount > 0 ? " opf-capsule-mixed" : " opf-capsule-done") },
						E("span", { className: "opf-pingwrap" },
							E("span", { className: "opf-pingring" }),
							E("span", { className: "opf-pingdot" })),
						E("span", { className: "opf-capsule-ok" },
							t("probing.done"),
							" ",
							E("span", { className: "opf-capsule-oknum" }, String(okCount)),
							" ",
							E("span", { className: "opf-capsule-badnum" }, String(badCount)),
							unmeasuredCount > 0
								? E("span", { className: "opf-capsule-skip" },
									"· " + t("probing.unmeasured") + " " + String(unmeasuredCount))
								: null),
						goneCount > 0
							? E("span", { className: "opf-capsule-gone" },
								t("probing.removed") + " " + String(goneCount))
							: null,
						reconfirmedCount > 0
							? E("span", { className: "opf-capsule-gone" },
								t("probing.reconfirmed") + " " + String(reconfirmedCount))
							: null);
				}
			}

			/* When the tier refused, said the quota was gone, or rejected the key,
			   the round learned nothing about those models — so it says exactly
			   that, once, instead of stamping each row with a red verdict that a
			   later working call would prove wrong. */
			var refusedNote = null;
			if (progress !== null && !progress.running && unmeasuredCount > 0) {
				var refusedWords = [];
				for (var word in unmeasuredWords) {
					if (hasOwnKey(unmeasuredWords, word)) refusedWords.push(word);
				}
				/* Name WHEN, or the retained refusal reads as a current fact.
				   A grey banner with no timestamp is how "the tier was gated
				   for five minutes yesterday" turns into "the probe says these
				   models don't work". */
				var refusedWhen = typeof progress.startedAt === "number" && progress.startedAt > 0
					? stampOf(progress.startedAt)
					: "";
				refusedNote = E("p", { className: "opf-note" },
					t("probing.roundRefused")
					+ (refusedWhen !== "" ? "（" + refusedWhen + "）" : "")
					+ "：" + refusedWords.join("、")
					+ " —— " + t("probing.notModelFault") + "，" + t("probing.retryHint"));
			}

			/* Why a vanished model vanished. Rendered only when the last round
			   actually took a model out of the list, and never more than a
			   couple of lines: this is a receipt for something that no longer
			   has a row, not a second list. A verdict the round only
			   RE-CONFIRMED gets its own line instead, because it removed
			   nothing — filing it under "removed this round" dates an earlier
			   round's change to this one, which is the receipt the reader
			   actually acts on. */
			var removedNote = null;
			if (progress !== null && !progress.running) {
				var removed = [];
				var reconfirmed = [];
				for (var goneId in liveResults) {
					if (!hasOwnKey(liveResults, goneId)) continue;
					var gone = liveResults[goneId];
					if (gone === null || gone.status !== "failed" || GONE_CODES[gone.code] !== true) continue;
					if (isFreshRemoval(gone)) removed.push(goneId);
					else reconfirmed.push(goneId);
				}
				var nameSome = function (word, ids) {
					var named = ids.slice(0, 3).join("、");
					var rest = ids.length - Math.min(ids.length, 3);
					return word + "：" + named + (rest > 0 ? t("probing.andMore") + " " + String(rest) : "");
				};
				var removalLines = [];
				if (removed.length > 0) removalLines.push(nameSome(t("probing.removed"), removed));
				if (reconfirmed.length > 0) removalLines.push(nameSome(t("probing.reconfirmed"), reconfirmed));
				if (removalLines.length > 0) {
					removedNote = E("p", { className: "opf-summaryline" }, removalLines.join("；"));
				}
			}

			var toolbarRight = stamp !== null || capsule !== null
				? E("div", { className: "opf-actions" }, capsule, stamp)
				: null;

			/* Account picker + per-account usage/quota. Selection is written
			   through the configForms scope; all display data comes from the
			   host's sanitized snapshot (never a token). */
			var selectedAccountId = scopeReady && typeof value.openCodeAccountId === "string"
				? value.openCodeAccountId.trim()
				: (hostWritable && typeof hostSettings.openCodeAccountId === "string"
					? hostSettings.openCodeAccountId
					: (accountSnapshot !== null && accountSnapshot !== undefined && typeof accountSnapshot.selectedAccountId === "string"
						? accountSnapshot.selectedAccountId
						: ""));
			var stat = function (label, value) {
				return E("span", { key: label, className: "opf-stat" },
					E("span", { className: "opf-stat-label" }, label),
					E("span", { className: "opf-stat-value" }, value));
			};
			var displayNameOf = function (account) {
				return account.email ? account.email : (account.accountID ? account.accountID : account.id);
			};
			// Capture the row id per render: the account loop uses `var`, so a
			// direct closure over `account` would let every radio select the last
			// account in the list.
			var chooseAccount = function (id) {
				return function () { selectAccount(id); };
			};
			var savedValue = function (entry) {
				return entry.savedUsd === undefined ? "—" : formatUsd(entry.savedUsd);
			};
			var unpricedNote = function (entry) {
				if (typeof entry.unpricedTokens !== "number" || entry.unpricedTokens <= 0) return null;
				return E("p", { className: "opf-account-note" },
					t("accounts.unpriced") + formatCount(entry.unpricedTokens));
			};
			var accountUsageBlock = function (account) {
				if (account.usage.status !== "ok") {
					var usageIssue = accountIssueText(t, account.usage);
					return E("p", { className: "opf-account-note" },
						t("accounts.usageUnavailable") + (usageIssue !== "" ? " · " + usageIssue : ""));
				}
				return E("div", { className: "opf-usage" },
					E("span", { className: "opf-usage-title" }, t("accounts.usage")),
					E("div", { className: "opf-usage-grid" },
						stat(t("accounts.tokens"), formatCount(account.usage.totalTokens)),
						stat(t("accounts.input"), formatCount(account.usage.inputTokens)),
						stat(t("accounts.output"), formatCount(account.usage.outputTokens)),
						stat(t("accounts.cacheRead"), formatCount(account.usage.cacheReadTokens)),
						stat(t("accounts.cacheWrite"), formatCount(account.usage.cacheWriteTokens)),
						stat(t("accounts.requests"), formatCount(account.usage.requests)),
						stat(t("accounts.saved"), savedValue(account.usage))),
					unpricedNote(account.usage));
			};
			var accountDailyBlock = function (account) {
				if (!account.daily) return null;
				if (account.daily.status !== "ok") {
					var dailyIssue = accountIssueText(t, account.daily);
					return E("p", { className: "opf-account-note" },
						t("accounts.todayUnavailable") + (dailyIssue !== "" ? " · " + dailyIssue : ""));
				}
				return E("div", { className: "opf-usage opf-usage-daily" },
					E("span", { className: "opf-usage-title" }, t("accounts.today")),
					E("div", { className: "opf-usage-grid" },
						stat(t("accounts.tokens"), formatCount(account.daily.totalTokens)),
						stat(t("accounts.input"), formatCount(account.daily.inputTokens)),
						stat(t("accounts.output"), formatCount(account.daily.outputTokens)),
						stat(t("accounts.cacheRead"), formatCount(account.daily.cacheReadTokens)),
						stat(t("accounts.cacheWrite"), formatCount(account.daily.cacheWriteTokens)),
						stat(t("accounts.requests"), formatCount(account.daily.requests)),
						stat(t("accounts.saved"), savedValue(account.daily))),
					unpricedNote(account.daily));
			};
			var accountQuotaBlock = function (account) {
				if (account.quota.status === "meters" && account.quota.meters.length > 0) {
					var meterRows = account.quota.meters.map(function (meter, index) {
						var meterPercent = finiteNumber(meter.percent);
						if (meterPercent === null) meterPercent = 0;
						var clamped = Math.max(0, Math.min(100, meterPercent));
						var meterLabel = meter.kind === "budget"
							? t("accounts.budget") + (typeof meter.ruleID === "string" && meter.ruleID !== "" ? " " + meter.ruleID : "")
							: t("accounts.window." + meter.window);
						var detailParts = [];
						if (meter.kind === "budget") {
							detailParts.push(formatUsd(meter.usedUsd) + " / " + formatUsd(meter.limitUsd));
						}
						if (meter.kind === "go" && meter.status === "rate-limited") {
							detailParts.push(t("accounts.status.ratelimited"));
						}
						var reset = finiteNumber(meter.resetsAt);
						if (reset !== null && reset > 0) {
							var resetText = stampOf(reset);
							if (resetText !== "") detailParts.push(t("accounts.reset") + " " + resetText);
						}
						var detail = detailParts.join(" · ");
						return E("div", { key: "meter-" + index, className: "opf-quota-row" },
							E("span", { className: "opf-quota-label" }, meterLabel),
							E("span", { className: "opf-bar" },
								E("span", { className: "opf-fill", style: { width: clamped + "%" } })),
							E("span", { className: "opf-stat-value" }, String(Math.round(meterPercent * 10) / 10) + "%"),
							detail !== "" ? E("span", { className: "opf-quota-detail" }, detail) : null);
					});
					return E("div", { className: "opf-quota" },
						E("div", { className: "opf-quota-title" }, t("accounts.quota")),
						meterRows);
				}
				if (account.quota.status === "none") {
					return E("p", { className: "opf-account-note" }, t("accounts.quotaNone"));
				}
				var quotaIssue = accountIssueText(t, account.quota);
				return E("p", { className: "opf-account-note" },
					t("accounts.quotaUnavailable") + (quotaIssue !== "" ? " · " + quotaIssue : ""));
			};
			var accountCheckBlock = function (account) {
				if (!account.check) return null;
				var status = account.check.status;
				var labelKey = status === "ok" ? "accounts.checkOk"
					: status === "quota" ? "accounts.checkQuota" : "accounts.checkError";
				var pillClass = status === "ok" ? "opf-probe opf-probe-ok"
					: status === "quota" ? "opf-probe opf-probe-fail" : "opf-probe opf-probe-wait";
				var parts = [];
				if (status !== "ok") {
					var issue = accountIssueText(t, account.check);
					if (issue !== "") parts.push(issue);
				}
				if (typeof account.check.ip === "string" && account.check.ip !== "") {
					parts.push(t("accounts.checkIp") + " " + account.check.ip);
				}
				var stamp = stampOf(account.check.checkedAt);
				if (stamp !== "") parts.push(t("accounts.checkedAt") + " " + stamp);
				var detail = parts.join(" · ");
				return E("div", { className: "opf-account-check" },
					E("span", { className: pillClass },
						status === "ok" ? checkIcon() : status === "quota" ? crossIcon() : null,
						E("span", null, t(labelKey))),
					detail !== "" ? E("span", { className: "opf-account-note" }, detail) : null);
			};

			var accountsBody;
			if (accountSnapshot === undefined) {
				accountsBody = E("p", { className: "opf-note" }, t("accounts.loading"));
			} else if (accountSnapshot === null) {
				accountsBody = E("p", { className: "opf-error" }, t("accounts.loadFailed"));
			} else {
				var accountRows = [];
				var selectedExists = selectedAccountId === "";
				for (var ai = 0; ai < accountSnapshot.accounts.length; ai++) {
					var account = accountSnapshot.accounts[ai];
					var isSelected = selectedAccountId === account.id;
					if (isSelected) selectedExists = true;
					var badges = [];
					if (isSelected) badges.push(E("span", { key: "selected", className: "opf-badge opf-badge-choice" }, t("accounts.selected")));
					if (account.active) badges.push(E("span", { key: "active", className: "opf-badge opf-badge-active" }, t("accounts.active")));
					if (account.expired) {
						badges.push(E("span", { key: "expired", className: "opf-badge opf-badge-warn" }, t("accounts.expired")));
					} else if (!account.usable) {
						badges.push(E("span", { key: "unusable", className: "opf-badge opf-badge-bad" }, t("accounts.unusable")));
					}
					var accountIdLine = account.id + (account.accountID ? " · " + account.accountID : "");
					accountRows.push(E("div", {
						key: account.id,
						className: "opf-account" + (isSelected ? " opf-account-selected" : "")
					},
						E("div", { className: "opf-account-head" },
							E("label", { className: "opf-account-pick" },
								E("input", {
									type: "radio",
									name: "opf-account",
									checked: isSelected,
									disabled: !writable,
									onChange: chooseAccount(account.id)
								}),
								E("span", { className: "opf-account-email" }, displayNameOf(account))),
							E.apply(null, ["span", { className: "opf-account-badges" }].concat(badges))),
						E("div", { className: "opf-account-id" }, accountIdLine),
						accountUsageBlock(account),
						accountDailyBlock(account),
						accountQuotaBlock(account),
						accountCheckBlock(account)));
				}
				var autoSelected = selectedAccountId === "";
				var autoRow = E("div", { className: "opf-account" + (autoSelected ? " opf-account-selected" : "") },
					E("label", { className: "opf-account-pick" },
						E("input", {
							type: "radio",
							name: "opf-account",
							checked: autoSelected,
							disabled: !writable,
							onChange: function () { selectAccount(""); }
						}),
						E("span", { className: "opf-account-email" }, t("accounts.auto"))));
				var effectiveText = t("accounts.effectiveLabel") + ": ";
				if (accountSnapshot.effectiveAccountId !== null) {
					var effectiveAccount = null;
					for (var ei = 0; ei < accountSnapshot.accounts.length; ei++) {
						if (accountSnapshot.accounts[ei].id === accountSnapshot.effectiveAccountId) {
							effectiveAccount = accountSnapshot.accounts[ei];
							break;
						}
					}
					effectiveText += (effectiveAccount !== null ? displayNameOf(effectiveAccount) : accountSnapshot.effectiveAccountId) + " · " + accountSnapshot.effectiveAccountId;
				} else {
					effectiveText += t("accounts.effectiveNone");
				}
				var savedTotals = function (which) {
					var total = 0;
					var any = false;
					var unpriced = 0;
					for (var si = 0; si < accountSnapshot.accounts.length; si++) {
						var entry = which === "daily"
							? accountSnapshot.accounts[si].daily
							: accountSnapshot.accounts[si].usage;
						if (!entry || entry.status !== "ok") continue;
						if (typeof entry.savedUsd === "number" && isFinite(entry.savedUsd)) {
							total += entry.savedUsd;
							any = true;
						}
						if (typeof entry.unpricedTokens === "number" && entry.unpricedTokens > 0) {
							unpriced += entry.unpricedTokens;
						}
					}
					return { total: total, any: any, unpriced: unpriced };
				};
				var savedMonth = savedTotals("usage");
				var savedToday = savedTotals("daily");
				if (accountSnapshot.accounts.length === 0) {
					accountsBody = E("div", null,
						E("p", { className: "opf-note" }, t("accounts.empty")));
				} else {
					accountsBody = E("div", null,
						E("div", { className: "opf-account-list" }, autoRow, accountRows),
						selectedExists ? null : E("p", { className: "opf-account-note" }, t("accounts.selectedMissing")),
						E("p", { className: "opf-account-note" }, effectiveText),
						E("div", { className: "opf-savings" },
							E("span", { className: "opf-usage-title" }, t("accounts.savingsTotal")),
							E("div", { className: "opf-usage-grid" },
								stat(t("accounts.savedToday"), savedToday.any ? formatUsd(savedToday.total) : "—"),
								stat(t("accounts.savedMonth"), savedMonth.any ? formatUsd(savedMonth.total) : "—")),
							E("p", { className: "opf-account-note" }, t("accounts.savedHint")),
							savedToday.unpriced > 0
								? E("p", { className: "opf-account-note" },
									t("accounts.savedToday") + " · " + t("accounts.unpriced") + formatCount(savedToday.unpriced))
								: null,
							savedMonth.unpriced > 0
								? E("p", { className: "opf-account-note" },
									t("accounts.savedMonth") + " · " + t("accounts.unpriced") + formatCount(savedMonth.unpriced))
								: null));
				}
			}
			var accountsSection = E("div", { className: "opf-accounts" },
				E("div", { className: "opf-accounts-head" },
					E("div", null,
						E("div", { className: "opf-subtitle" }, t("accounts.title")),
						E("p", { className: "opf-subdesc" }, t("accounts.desc"))),
					E("div", { className: "opf-actions" },
						E("button", {
							type: "button",
							className: "opf-btn" + (checkBusy ? " opf-btn-probing" : ""),
							title: t("accounts.checkDesc"),
							disabled: checkBusy || accountsBusy || accountSnapshot === undefined,
							onClick: checkAccounts
						}, checkBusy ? spinnerIcon(true) : checkIcon(),
							E("span", null, checkBusy ? t("accounts.checking") : t("accounts.check"))),
						E("button", {
							type: "button",
							className: "opf-btn",
							disabled: accountsBusy || checkBusy || accountSnapshot === undefined,
							onClick: refreshAccounts
						}, refreshIcon(), E("span", null, accountsBusy ? t("accounts.refreshing") : t("accounts.refresh"))))),
				accountsBody,
				accountError ? E("p", { className: "opf-error" }, accountError) : null);

			return E("div",
				{ className: "opf-card" },
				E("div", { className: "opf-head" },
					E("div", { className: "opf-title" }, t("title")),
					E("p", { className: "opf-desc" }, t("cardDesc")),
					E("div", { className: "opf-toolbar" },
						E("div", { className: "opf-actions" },
							E("button", {
								type: "button",
								className: "opf-btn",
								disabled: busy || probing,
								onClick: refresh
							}, refreshIcon(), E("span", null, busy ? t("refreshing") : t("refresh"))),
							E("button", {
								type: "button",
								className: "opf-btn" + (probing ? " opf-btn-probing" : ""),
								disabled: probing,
								onClick: probe
							}, probing ? spinnerIcon(true) : searchIcon(), E("span", null, probing ? t("probing") : t("probe")))),
						toolbarRight)),
				E("div", { className: "opf-body" },
					settingsNote,
					untrustedNote,
					unclassifiedNote,
					removedNote,
					refusedNote,
					listArea,
					accountsSection,
					error ? E("p", { className: "opf-error" }, error) : null,
					probeError ? E("p", { className: "opf-error" }, probeError) : null),
				E("div", { className: "opf-foot" },
					E("p", { className: "opf-hint" }, t("hint")),
					legend));
		}

		// ── plugin ────────────────────────────────────────────────────────────

		exports.name = "dsh-opencode-free/client";

		/**
		 * Required client services: only era-guaranteed ones are hard-injected;
		 * the settings face is acquired OPTIONALLY (a missing configForms on a
		 * stripped-down host must not take the card down with it).
		 */
		exports.inject = ["locale", "slots"];

		exports.apply = function (ctx) {
			// The settings face: one ConfigForm per live profile entry; the form
			// key is the row id "opencode-free" (contract: getSnapshot/set/subscribe).
			var scope = null;

			try {
				ctx.inject(["configForms"], function (fctx) {
					try {
						var forms = fctx && fctx.configForms;
						if (forms && typeof forms.get === "function") scope = forms.get(SETTINGS_NAMESPACE);
					} catch (error) {
						console.warn(TAG + " configForms acquisition failed:", error && error.message ? error.message : error);
					}
				});
			} catch (error) {
				console.warn(TAG + " configForms wiring failed:", error && error.message ? error.message : error);
			}
			/* The card's only copy entry point: a live lookup, never a captured
			   dictionary — the language preference switches without a reload. */
			var t = translatorOf(ctx);

			ctx.effect(function () {
				var disposers = [ensureStyles()];
				try {
					if (ctx.locale && typeof ctx.locale.register === "function") {
						var disposeDict = ctx.locale.register(NS, { zh: zh, en: en });
						if (typeof disposeDict === "function") disposers.push(disposeDict);
					}
				} catch (error) {
					console.warn(TAG + " dictionary registration failed:", error && error.message ? error.message : error);
				}
				return function () {
					for (var i = 0; i < disposers.length; i++) {
						try {
							if (typeof disposers[i] === "function") disposers[i]();
						} catch (error) { /* best effort */ }
					}
				};
			}, "dsh-opencode-free: styles, dictionaries");

			// Guarded registration: a thrown register degrades this one seat,
			// never the plugin fiber.
			try {
				var slots = ctx.slots;
				if (!slots || typeof slots.inject !== "function") {
					console.warn(TAG + " slots service unavailable; settings card idle");
					return;
				}
				var injected = function () {
					// The inject factory's returned members become the component's
					// props: the bound settings scope AND the ctx ride here as
					// PLAIN members (top-level options fields do NOT reach it).
					return { scope: scope, ctx: ctx };
				};
				// The detail page's bundle configuration seat, keyed by the
				// PACKAGE name. Each inject waits for its own slot declaration.
				slots.inject("plugins.bundle.config", function () {
					return slots.register({
						name: "plugins.bundle.config",
						key: SLOT_KEY,
						locale: NS,
						inject: injected
					}, function BundleConfigWithBoundary(props) {
						return E(LocaleLive, { ctx: ctx, t: t, cardProps: props });
					});
				});
			} catch (error) {
				console.warn(TAG + " settings card registration failed:", error && error.message ? error.message : error);
			}
		};

		return module.exports;
	}
});
