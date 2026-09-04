import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

// v0.5.0 — usageState migration layer (see plans/footer-plugin-upgrade-v1.md §3):
//   1. Primary hook is now `reply_payload_sending`, consuming the per-turn
//      `usageState` snapshot (model/usage/context/fallback/cost/duration).
//      `message_sending` remains as the fallback channel for deliveries where
//      usageState is absent (durable replay / no run correlation).
//   2. Fallback annotation from usageState (fallbackUsed/requested/resolvedRef);
//      cost (turnUsd) and duration (durationMs) rendered when present
//      (showCost/showDuration config, default on). Fields verified against the
//      2026.9.1 plugin-entry .d.ts contract.
//   3. runId consumption set shared across hooks + content dedup — prevents
//      double-appends when both outbound hooks observe the same message.
//   4. Media-only / caption-less payloads are skipped with a structured log;
//      the spoken transcript is never rewritten.
//   5. The legacy `before_dispatch` outbound append is removed (current API
//      treats it as an inbound claim seam).
// llm_output capture stays as a hard constraint: it feeds the fallback path
// and subagent usage aggregation.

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

// Defensive mirror of PluginHookReplyUsageState (2026.9.1).
type UsageStateLike = {
  provider?: string;
  model?: string;
  resolvedRef?: string;
  requested?: string;
  fallbackUsed?: boolean;
  overrideSource?: string;
  turnUsd?: number;
  durationMs?: number;
  contextTokenBudget?: number;
  contextUsedTokens?: number;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  lastUsage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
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
  showCost?: boolean;
  showDuration?: boolean;
};

const FOOTER_LIMIT = 3800;
const USAGE_STALE_MS = 5 * 60 * 1000;

const recentBySession = new Map<string, Usage>();
const recentOutputs: Usage[] = [];
const sessionModelCache = new Map<string, { value: SessionModelState | null; ts: number }>();
const SESSION_MODEL_CACHE_MS = 30000;

// Turn-boundary guards. runId is exact for reply_payload_sending; the
// session-scoped map (with timeout fallback) covers hooks without runId.
const footerConsumedPerSession = new Map<string, number>();
const FOOTER_TURN_TIMEOUT_MS = 120000;
const footerByRun = new Map<string, number>();
const RUN_TTL_MS = 5 * 60 * 1000;

let runtimeApi: any = null;

function logSkip(reason: string, detail: Record<string, unknown>, level: "debug" | "info" = "debug") {
  try {
    runtimeApi?.logger?.[level]?.(`[output-metrics-footer] skip: ${reason}`, detail);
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

function isRunConsumed(runId?: string): boolean {
  if (!runId) return false;
  const ts = footerByRun.get(runId);
  if (!ts) return false;
  if (Date.now() - ts > RUN_TTL_MS) {
    footerByRun.delete(runId);
    return false;
  }
  return true;
}

function markRunConsumed(runId?: string) {
  if (!runId) return;
  footerByRun.set(runId, Date.now());
  while (footerByRun.size > 500) {
    const oldest = footerByRun.keys().next().value;
    if (!oldest) break;
    footerByRun.delete(oldest);
  }
}

function agentIdFromSessionKey(sessionKey?: string): string | undefined {
  const match = /^agent:([^:]+):/.exec(sessionKey ?? "");
  return match?.[1];
}

// --- SDK data sources (v0.4.0) ---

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

function costFmt(v?: number): string | undefined {
  if (!Number.isFinite(v) || Number(v) <= 0) return undefined;
  return `$${Number(v) >= 0.01 ? Number(v).toFixed(3) : Number(v).toFixed(4)}`;
}

function durFmt(ms?: number): string | undefined {
  if (!Number.isFinite(ms) || Number(ms) <= 0) return undefined;
  const x = Number(ms);
  if (x >= 60000) return `${Math.floor(x / 60000)}m${Math.round((x % 60000) / 1000)}s`;
  if (x >= 1000) return `${(x / 1000).toFixed(1)}s`;
  return `${Math.round(x)}ms`;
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

// --- captured-usage aggregation (fallback path) ---

function latestUsage(sessionKey?: string): Usage | undefined {
  if (!sessionKey) return undefined;
  const u = recentBySession.get(sessionKey);
  if (u && Date.now() - u.ts > USAGE_STALE_MS) {
    recentBySession.delete(sessionKey);
    return undefined;
  }
  return u;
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

// --- footer construction (pure functions) ---

// Primary: per-turn usageState snapshot.
function buildPartsFromUsageState(us: UsageStateLike, opts: { showCost: boolean; showDuration: boolean }): string[] {
  const label = us.resolvedRef || modelLabel(us.provider, us.model);
  const callUsage = us.lastUsage ?? us.usage ?? {};
  const aggUsage = us.usage ?? {};
  const used = us.contextUsedTokens ?? Math.max(0, (aggUsage.input ?? 0) + (aggUsage.cacheRead ?? 0) + (aggUsage.cacheWrite ?? 0));
  const win = us.contextTokenBudget && us.contextTokenBudget > 0
    ? us.contextTokenBudget
    : contextWindowFromConfig(us.provider, us.model);
  const ctxPct = win ? Math.round((used / win) * 100) : undefined;

  const parts = [
    `${colorForUsage(ctxPct)} ↑${fmt(callUsage.input)} ↓${fmt(callUsage.output)}`,
    win ? `ctx ${fmt(used)}/${fmt(win)} ${Number.isFinite(ctxPct) ? ctxPct : "n/a"}%` : "ctx n/a",
    label,
  ];

  const cost = opts.showCost ? costFmt(us.turnUsd) : undefined;
  if (cost) parts.splice(2, 0, cost);
  const dur = opts.showDuration ? durFmt(us.durationMs) : undefined;
  if (dur) parts.splice(cost ? 3 : 2, 0, dur);

  if (us.fallbackUsed) {
    parts.unshift(`⚠️ 降级：${us.requested || "?"} → ${us.resolvedRef || label}`);
  } else if (typeof us.overrideSource === "string" && /user|manual/i.test(us.overrideSource) && us.resolvedRef) {
    if (!sameModelRef(us.requested, us.resolvedRef)) parts.unshift(`📌 手动模型：${us.resolvedRef}`);
  }

  return parts;
}

// Fallback: llm_output-captured usage with session-entry annotations (v0.4.0 path).
function buildPartsFromCaptured(usage: Usage, opts: { appendSubagents: boolean; cacheMs: number }): string[] {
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

// Plain-text append with staged shrink near the limit.
function appendFooter(content: string, footer: string): string {
  if (hasMetricsFooter(content)) return content;
  const line = `\n\n${footer}`;
  if (content.length + line.length <= FOOTER_LIMIT) return `${content}${line}`;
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
  const parts = buildPartsFromCaptured(usage, { appendSubagents: cfg.appendSubagents !== false, cacheMs: cfg.cacheMs ?? 120000 });
  markFooterConsumed(ctx?.sessionKey);
  const out = appendFooter(String(event.content), parts.join(" · "));
  if (out === String(event.content)) {
    logSkip("over-limit-after-shrink", { sessionKey: ctx?.sessionKey, len: String(event.content).length }, "info");
    return undefined;
  }
  return { content: out };
}

function channelAllowed(channel: string, ctx: any, cfg: Config): boolean {
  const enabledChannels = cfg.enabledChannels ?? [];
  if (enabledChannels.length > 0 && !enabledChannels.includes(channel)) {
    logSkip("channel-not-enabled", { channel });
    return false;
  }
  if ((cfg.disabledChannels ?? []).includes(channel)) {
    logSkip("channel-disabled", { channel });
    return false;
  }
  if ((cfg.disabledConversations ?? []).includes(ctx?.conversationId)) {
    logSkip("conversation-disabled", { conversationId: ctx?.conversationId });
    return false;
  }
  return true;
}

export default definePluginEntry({
  id: "openclaw-output-metrics-footer",
  name: "OpenClaw Output Metrics Footer",
  description: "Append compact context/token/cost metrics to OpenClaw channel outputs.",
  register(api) {
    runtimeApi = api;
    const cfg = (api.pluginConfig ?? {}) as Config;
    if (cfg.enabled === false) return;
    const cacheMs = cfg.cacheMs ?? 120000;

    api.on(
      "llm_output",
      async (event: any, ctx: any) => {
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

    // Primary outbound path: normalized reply payloads with per-turn usageState.
    api.on(
      "reply_payload_sending",
      async (event: any, ctx: any) => {
        const payload = event?.payload;
        if (!payload || typeof payload !== "object") {
          logSkip("payload-missing", {});
          return;
        }
        const text = payload.text;
        if (typeof text !== "string" || !text) {
          logSkip("payload-no-text", {}); // media-only / caption-less payload
          return;
        }
        const channel = String(event.channel ?? ctx.channelId ?? "");
        if (!channelAllowed(channel, ctx, cfg)) return;
        if (hasMetricsFooter(text)) return;

        const runId = event.runId ?? ctx.runId;
        if (isRunConsumed(runId) || isFooterConsumed(event.sessionKey ?? ctx.sessionKey)) return;

        const us: UsageStateLike | undefined = event.usageState;
        let out: string | undefined;
        if (us && typeof us === "object" && (us.usage || us.lastUsage || us.model || us.contextTokenBudget || us.resolvedRef)) {
          const parts = buildPartsFromUsageState(us, {
            showCost: cfg.showCost !== false,
            showDuration: cfg.showDuration !== false,
          });
          markRunConsumed(runId);
          markFooterConsumed(event.sessionKey ?? ctx.sessionKey);
          const appended = appendFooter(text, parts.join(" · "));
          if (appended !== text) out = appended;
          else logSkip("over-limit-after-shrink", { runId, len: text.length }, "info");
        } else {
          // usageState absent (durable replay / no run correlation) — captured fallback.
          const res = tryAppend(api, { content: text }, { sessionKey: event.sessionKey ?? ctx.sessionKey }, cfg);
          if (res?.content) out = res.content;
        }
        if (out === undefined) return;
        return { payload: { ...payload, text: out } };
      },
      { name: "openclaw-output-metrics-footer-reply-payload-sending" },
    );

    // Fallback outbound path for content-level sends without payloads.
    api.on(
      "message_sending",
      async (event: any, ctx: any) => {
        const channel = String(ctx.channelId ?? event.metadata?.channel ?? "");
        if (!channelAllowed(channel, ctx, cfg)) return;
        if (!event.content || typeof event.content !== "string") {
          logSkip("no-text-content", {});
          return;
        }
        if (isFooterConsumed(ctx.sessionKey)) return;
        return tryAppend(api, event, ctx, cfg);
      },
      { name: "openclaw-output-metrics-footer-message-sending" },
    );
  },
});
