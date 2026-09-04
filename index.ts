import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

// v0.4.0 — SDK minimal fix layer (see plans/footer-plugin-upgrade-v1.md §3):
//   1. All data sources go through the plugin SDK runtime API. Zero file reads,
//      zero SQLite queries (fixes the three dead hardcoded paths from v0.3).
//   2. Codex quota fetch removed entirely: no OAuth token handling, no outbound
//      network calls. Quota fields are omitted (no placeholder data).
//   3. Context window resolved dynamically: runtime contextTokenBudget first,
//      then models.providers[*].models[].contextWindow from runtime config.
//   4. Plain-text footer (no italic markdown), staged shrink near the 3800
//      char limit instead of dropping the whole footer line.
//   5. Structured skip logging on every skip path (root-cause fix for v0.3's
//      silent degradation).
// Kept from v0.3 for v0.5.0 migration: llm_output capture, message_sending +
// before_dispatch append paths, per-session footer-once map.

type Usage = {
  provider?: string;
  model?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  ts: number;
  sessionKey?: string;
  contextTokenBudget?: number;
};

type SessionModelState = {
  providerOverride?: string;
  modelOverride?: string;
  modelOverrideSource?: "auto" | "user";
  modelOverrideFallbackOriginProvider?: string;
  modelOverrideFallbackOriginModel?: string;
};

type Config = {
  enabled?: boolean;
  enabledChannels?: string[];
  disabledConversations?: string[];
  disabledChannels?: string[];
  cacheMs?: number;
  contextReserveTokens?: number;
  appendSubagents?: boolean;
};

const FOOTER_LIMIT = 3800;

const recentBySession = new Map<string, Usage>();
const recentOutputs: Usage[] = [];
const sessionModelCache = new Map<string, { value: SessionModelState | null; ts: number }>();
const SESSION_MODEL_CACHE_MS = 30000;

// v0.5.0 will replace this with runId-based turn alignment.
const footerConsumedPerSession = new Map<string, number>();
const FOOTER_TURN_TIMEOUT_MS = 120000;

// Runtime API captured at registration; used for config + session reads.
let runtimeApi: any = null;

function logSkip(reason: string, detail: Record<string, unknown>, level: "debug" | "info" = "debug") {
  try {
    const logger = runtimeApi?.logger;
    logger?.[level]?.(`[output-metrics-footer] skip: ${reason}`, detail);
  } catch {
    // logging must never break the pipeline
  }
}

function isFooterConsumed(sessionKey?: string): boolean {
  if (!sessionKey) return false;
  const ts = footerConsumedPerSession.get(sessionKey);
  if (!ts) return false;
  if (Date.now() - ts > FOOTER_TURN_TIMEOUT_MS) {
    footerConsumedPerSession.delete(sessionKey);
    return false;
  }
  return true;
}

function markFooterConsumed(sessionKey?: string) {
  footerConsumedPerSession.set(sessionKey ?? "_default", Date.now());
}

function resetFooterForSession(sessionKey?: string) {
  if (sessionKey) footerConsumedPerSession.delete(sessionKey);
  else footerConsumedPerSession.clear();
}

function agentIdFromSessionKey(sessionKey?: string): string | undefined {
  const match = /^agent:([^:]+):/.exec(sessionKey ?? "");
  return match?.[1];
}

// --- SDK data sources (replaces v0.3 raw file reads) ---

function readPrimaryModel(agentId?: string): string {
  try {
    const cfg = runtimeApi?.runtime?.config?.current?.();
    const agents = cfg?.agents;
    const per = agentId && agents?.entries?.[agentId]?.model?.primary;
    const def = agents?.defaults?.model?.primary;
    const value = per ?? def;
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

function contextWindowFromConfig(provider?: string, model?: string): number | undefined {
  if (!provider || !model) return undefined;
  try {
    const cfg = runtimeApi?.runtime?.config?.current?.();
    const list: unknown[] = cfg?.models?.providers?.[provider]?.models;
    if (!Array.isArray(list)) return undefined;
    const hit = list.find((m) => (m as { id?: string })?.id === model) as { contextWindow?: unknown } | undefined;
    const w = hit?.contextWindow;
    return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : undefined;
  } catch {
    return undefined;
  }
}

function readSessionModelState(sessionKey?: string): SessionModelState | null {
  if (!sessionKey) return null;
  const cached = sessionModelCache.get(sessionKey);
  if (cached && Date.now() - cached.ts < SESSION_MODEL_CACHE_MS) return cached.value;

  let value: SessionModelState | null = null;
  const agentId = agentIdFromSessionKey(sessionKey);
  try {
    const entry = runtimeApi?.runtime?.agent?.session?.getSessionEntry?.({ agentId, sessionKey });
    if (entry && typeof entry === "object") {
      value = {
        providerOverride: typeof entry.providerOverride === "string" ? entry.providerOverride : undefined,
        modelOverride: typeof entry.modelOverride === "string" ? entry.modelOverride : undefined,
        modelOverrideSource:
          entry.modelOverrideSource === "auto" || entry.modelOverrideSource === "user"
            ? entry.modelOverrideSource
            : undefined,
        modelOverrideFallbackOriginProvider:
          typeof entry.modelOverrideFallbackOriginProvider === "string"
            ? entry.modelOverrideFallbackOriginProvider
            : undefined,
        modelOverrideFallbackOriginModel:
          typeof entry.modelOverrideFallbackOriginModel === "string"
            ? entry.modelOverrideFallbackOriginModel
            : undefined,
      };
    }
  } catch {
    value = null;
  }

  sessionModelCache.set(sessionKey, { value, ts: Date.now() });
  while (sessionModelCache.size > 200) {
    const oldest = sessionModelCache.keys().next().value;
    if (!oldest) break;
    sessionModelCache.delete(oldest);
  }
  return value;
}

// --- formatting helpers ---

function n(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function fmt(v?: number): string {
  if (!Number.isFinite(v)) return "n/a";
  const x = Number(v);
  if (x >= 1_000_000) return `${Math.round(x / 100_000) / 10}m`;
  if (x >= 10_000) return `${Math.round(x / 1000)}k`;
  if (x >= 1000) return `${Math.round(x / 100) / 10}k`;
  return String(Math.round(x));
}

function colorForUsage(percent?: number): string {
  if (!Number.isFinite(percent)) return "⚪";
  if (Number(percent) >= 70) return "🔴";
  if (Number(percent) >= 50) return "🟡";
  return "🟢";
}

function modelLabel(provider?: string, model?: string): string {
  const m = model || "model";
  if (!provider || m.includes("/")) return m;
  return `${provider}/${m}`;
}

function sameModelRef(a?: string, b?: string): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

// --- usage aggregation ---

function latestUsage(sessionKey?: string): Usage | undefined {
  // Strict session isolation: show nothing rather than another session's data.
  if (!sessionKey) return undefined;
  return recentBySession.get(sessionKey);
}

function aggregateSubagents(root: Usage | undefined, cacheMs: number): { input: number; output: number } | null {
  if (!root) return null;
  const cutoff = Date.now() - cacheMs;
  let input = 0;
  let output = 0;
  for (const u of recentOutputs) {
    if (u === root || u.ts < cutoff) continue;
    if (Math.abs(root.ts - u.ts) > cacheMs) continue;
    if (u.sessionKey && root.sessionKey && u.sessionKey === root.sessionKey) continue;
    input += u.input ?? 0;
    output += u.output ?? 0;
  }
  return input || output ? { input, output } : null;
}

// --- footer construction (pure) ---

function buildFooterParts(usage: Usage, opts: { appendSubagents: boolean; cacheMs: number }): string[] {
  const label = modelLabel(usage.provider, usage.model);
  const cfgWin = contextWindowFromConfig(usage.provider, usage.model);
  const win = usage.contextTokenBudget && usage.contextTokenBudget > 0 ? usage.contextTokenBudget : cfgWin;
  const contextUsed = Math.max(0, (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0));
  const ctxPct = win ? Math.round((contextUsed / win) * 100) : undefined;
  const parts = [
    `${colorForUsage(ctxPct)} ↑${fmt(usage.input)} ↓${fmt(usage.output)}`,
    win ? `ctx ${fmt(contextUsed)}/${fmt(win)} ${Number.isFinite(ctxPct) ? ctxPct : "n/a"}%` : "ctx n/a",
    label,
  ];

  const primary = readPrimaryModel(agentIdFromSessionKey(usage.sessionKey));
  const sessionModel = readSessionModelState(usage.sessionKey);
  const selectedLabel = sessionModel?.modelOverride
    ? modelLabel(sessionModel.providerOverride, sessionModel.modelOverride)
    : undefined;
  const fallbackOrigin = sessionModel?.modelOverrideFallbackOriginModel
    ? modelLabel(sessionModel.modelOverrideFallbackOriginProvider, sessionModel.modelOverrideFallbackOriginModel)
    : undefined;
  const reason = Number.isFinite(ctxPct) && Number(ctxPct) >= 100 ? "context overflow" : "provider error/timeout";

  if (sessionModel?.modelOverrideSource === "auto") {
    parts.unshift(`⚠️ 自动降级：${fallbackOrigin ?? primary ?? "primary"} → ${selectedLabel ?? label}（${reason}）`);
  } else if (sessionModel?.modelOverrideSource === "user") {
    if (selectedLabel && !sameModelRef(selectedLabel, label)) {
      parts.unshift(`⚠️ 自动降级：${selectedLabel} → ${label}（${reason}）`);
    } else if (selectedLabel && primary && !sameModelRef(selectedLabel, primary)) {
      parts.unshift(`📌 手动模型：${selectedLabel}`);
    }
  } else if (primary && !sameModelRef(label, primary)) {
    parts.unshift(`模型切换：${primary} → ${label}（原因未知）`);
  }

  if (opts.appendSubagents) {
    const sub = aggregateSubagents(usage, opts.cacheMs);
    if (sub) parts.push(`sub ↑${fmt(sub.input)} ↓${fmt(sub.output)}`);
  }

  return parts;
}

function hasMetricsFooter(content: string): boolean {
  return content.includes("↑") && (content.includes("%ctx") || /\bctx\s+(?:\d|n\/a)/.test(content));
}

// Plain-text append with staged shrink near the limit (v0.4.0: no italic markdown).
function appendFooter(content: string, footer: string): string {
  if (hasMetricsFooter(content)) return content;
  const line = `\n\n${footer}`;
  if (content.length + line.length <= FOOTER_LIMIT) return `${content}${line}`;
  // Near limit: drop trailing (least essential) parts instead of losing the footer.
  const parts = footer.split(" · ");
  while (parts.length > 2) {
    parts.pop();
    const short = `\n\n${parts.join(" · ")}`;
    if (content.length + short.length <= FOOTER_LIMIT) return `${content}${short}`;
  }
  return content;
}

function tryAppend(api: any, event: { content?: unknown }, ctx: any, cfg: Config): { content: string } | undefined {
  const usage = latestUsage(ctx?.sessionKey);
  if (!usage) {
    logSkip("no-usage-for-session", { sessionKey: ctx?.sessionKey }, "info");
    return undefined;
  }
  const parts = buildFooterParts(usage, { appendSubagents: cfg.appendSubagents !== false, cacheMs: cfg.cacheMs ?? 120000 });
  markFooterConsumed(ctx?.sessionKey);
  const out = appendFooter(String(event.content), parts.join(" · "));
  if (out === String(event.content)) {
    logSkip("over-limit-after-shrink", { sessionKey: ctx?.sessionKey, len: String(event.content).length }, "info");
    return undefined;
  }
  return { content: out };
}

export default definePluginEntry({
  id: "openclaw-output-metrics-footer",
  name: "OpenClaw Output Metrics Footer",
  description: "Append compact context/token metrics to OpenClaw channel outputs.",
  register(api) {
    runtimeApi = api;
    const cfg = (api.pluginConfig ?? {}) as Config;
    if (cfg.enabled === false) return;
    const cacheMs = cfg.cacheMs ?? 120000;

    api.on(
      "llm_output",
      async (event: any, ctx: any) => {
        // lastAssistant.usage is the single last API call's usage; event.usage
        // accumulates across all calls in a turn and inflates context %.
        const lastCallUsage = event.lastAssistant?.usage;
        const singleInput = lastCallUsage
          ? n(lastCallUsage.input ?? lastCallUsage.input_tokens ?? lastCallUsage.prompt_tokens ?? lastCallUsage.promptTokens)
          : undefined;
        const singleOutput = lastCallUsage
          ? n(lastCallUsage.output ?? lastCallUsage.output_tokens ?? lastCallUsage.completion_tokens ?? lastCallUsage.completionTokens)
          : undefined;
        const singleCacheRead = lastCallUsage
          ? n(lastCallUsage.cacheRead ?? lastCallUsage.cache_read ?? lastCallUsage.cache_read_tokens ?? lastCallUsage.cached_tokens)
          : undefined;
        const singleCacheWrite = lastCallUsage
          ? n(lastCallUsage.cacheWrite ?? lastCallUsage.cache_write ?? lastCallUsage.cache_write_tokens)
          : undefined;

        const usage: Usage = {
          provider: event.provider ?? ctx.modelProviderId,
          model: event.model ?? ctx.modelId,
          input: singleInput ?? n(event.usage?.input),
          output: singleOutput ?? n(event.usage?.output),
          cacheRead: singleCacheRead ?? n(event.usage?.cacheRead),
          cacheWrite: singleCacheWrite ?? n(event.usage?.cacheWrite),
          total: n(event.usage?.total),
          ts: Date.now(),
          sessionKey: ctx.sessionKey,
          contextTokenBudget: n(event.contextTokenBudget ?? ctx.contextTokenBudget),
        };
        recentOutputs.push(usage);
        if (usage.sessionKey) recentBySession.set(usage.sessionKey, usage);
        while (recentOutputs.length > 80) recentOutputs.shift();
        resetFooterForSession(ctx.sessionKey);
      },
      { name: "openclaw-output-metrics-footer-llm-output" },
    );

    api.on(
      "message_sending",
      async (event: any, ctx: any) => {
        const channel = String(ctx.channelId ?? event.metadata?.channel ?? "");
        const enabledChannels = cfg.enabledChannels ?? [];
        if (enabledChannels.length > 0 && !enabledChannels.includes(channel)) {
          logSkip("channel-not-enabled", { channel });
          return;
        }
        if ((cfg.disabledChannels ?? []).includes(ctx.channelId)) {
          logSkip("channel-disabled", { channel });
          return;
        }
        if ((cfg.disabledConversations ?? []).includes(ctx.conversationId)) {
          logSkip("conversation-disabled", { conversationId: ctx.conversationId });
          return;
        }
        if (!event.content || typeof event.content !== "string") {
          logSkip("no-text-content", {});
          return;
        }
        if (isFooterConsumed(ctx.sessionKey)) return;
        return tryAppend(api, event, ctx, cfg);
      },
      { name: "openclaw-output-metrics-footer-message-sending" },
    );

    // v0.4.0 keeps this legacy outbound append path for sessions that bypass
    // message_sending; v0.5.0 removes it in favor of reply_payload_sending.
    api.on(
      "before_dispatch",
      async (event: any, ctx: any) => {
        if (!event.content || typeof event.content !== "string") return;
        if (hasMetricsFooter(event.content)) return;
        if (isFooterConsumed(ctx.sessionKey)) return;
        return tryAppend(api, event, ctx, cfg);
      },
      { name: "openclaw-output-metrics-footer-before-dispatch" },
    );
  },
});
