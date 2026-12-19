import type {
  PluginButtonContentProps,
  PluginButtonIconProps,
  PluginButtonRegistration,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { ComponentType } from "react";
import { useEffect } from "react";
import { Text, View } from "react-native";
import type { LiveUsageResult, LiveUsageSupported } from "../shared/rpc.ts";
import {
  fmtClock,
  fmtCost,
  fmtDur,
  fmtHit,
  fmtSec,
  fmtTokens,
  fmtTps,
  pillLabel,
  threadHitPct,
  threadTokens,
  usagePillLabel,
  usagePillTitle,
} from "./format.ts";
import { useLiveUsage } from "./use-live-usage.ts";
import { useTurnClock, type LiveTurnClock } from "./use-turn-clock.ts";

function hitColor(theme: PluginTheme, hit: number | null): string {
  if (hit === null) return theme.colors.foregroundMuted;
  if (hit < 50) return theme.colors.statusDanger;
  if (hit < 90) return theme.colors.statusWarning;
  return theme.colors.foreground;
}

export type PillVariant = "speed" | "usage";

/**
 * Icon component for one agent's pill. Polling lives here because Paseo mounts
 * pill icons only for visible agents, which is exactly when polling is wanted.
 *
 * Paseo caps a composer pill at 160px (≈90px of label text), so the metrics are
 * split across two pills: `speed` (t/s · 首字) and `usage` (缓存 · tok). The speed
 * pill is always mounted and decides whether the usage pill is visible: a
 * provider the daemon cannot read keeps its single "–" pill instead of two
 * placeholders. Keeping that switch on the speed pill means a usage pill that
 * gets hidden can still be shown again when a readable source shows up.
 */
export function createPillIcon(
  getHandle: () => PluginButtonRegistration | null,
  agentId: string,
  variant: PillVariant = "speed",
  getUsageHandle?: () => PluginButtonRegistration | null,
): ComponentType<PluginButtonIconProps> {
  return function LiveUsagePillIcon(props: PluginButtonIconProps) {
    const { data } = useLiveUsage(agentId);
    // Acquires the shared per-agent timeline clock while this pill is mounted.
    useTurnClock(agentId);
    useEffect(() => {
      if (variant === "usage") {
        getHandle()?.update({ label: usagePillLabel(data), title: usagePillTitle(data) });
        return;
      }
      getHandle()?.update({ label: pillLabel(data) });
      // A supported provider can still have no thread-level numbers yet (for
      // example a context-only snapshot). Don't leave a second "–" pill there.
      getUsageHandle?.()?.update({
        visible: data?.supported === true && usagePillLabel(data) !== "–",
      });
    }, [data]);
    if (variant === "usage") {
      return <Icon name="Database" size={props.size} color={props.color} />;
    }
    const active = data?.supported === true && data.inFlight;
    return <Icon name={active ? "Activity" : "Gauge"} size={props.size} color={props.color} />;
  };
}

function Row({
  label,
  value,
  color,
  theme,
}: {
  label: string;
  value: string;
  color?: string;
  theme: PluginTheme;
}) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 16 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
      <Text style={{ color: color ?? theme.colors.foreground, fontSize: 12, textAlign: "right" }}>
        {value}
      </Text>
    </View>
  );
}

function phaseLine(
  waitMs: number | null,
  thinkMs: number | null,
  outMs: number | null,
  toolMs: number,
  format: (ms: number) => string,
): string {
  // null = that phase was never observed (the turn start or the phase itself
  // happened before the subscription attached): show `–`, never a 0 it did not
  // measure.
  const shown = (ms: number | null) => (ms === null ? "–" : format(ms));
  return `等待 ${shown(waitMs)} · 思考 ${shown(thinkMs)} · 输出 ${shown(outMs)} · 工具 ${format(
    toolMs,
  )}`;
}

/**
 * Mirrors the pi statusline's metric set: 行1 (context / cost / hit rate / last
 * request clock), 行2 (decode + this turn's wait/think/out/tool, live), 行3
 * (thread totals). The Token row spells the thread's four buckets out so the
 * total is checkable; hit rate is the thread-level one (DSH's own definition).
 *
 * For dsh the speed rows are dsh's OWN accounting (`dsh-tui` 的会话统计): 输出速度
 * divides output by the decode window only — the first-token wait and tool
 * execution are in neither the numerator nor the denominator.
 */
function Details({
  data,
  theme,
  clock,
}: {
  data: LiveUsageSupported;
  theme: PluginTheme;
  clock: LiveTurnClock;
}) {
  const last = data.last;
  const rows: Array<{ label: string; value: string; color?: string }> = [];

  // Everything below is a value the provider actually reported. Nothing is
  // derived from a price table, a character count, or a ratio.
  const fileTps = last?.tokensPerSecond ?? null;
  const speed = data.speed;
  const cost = data.cost ? fmtCost(data.cost.value, data.cost.currency) : null;
  const hit = threadHitPct(data);
  const hitText = hit !== null ? `${hit.toFixed(1)}%` : null;

  // This turn goes FIRST: it is what the user is watching right now. Every value
  // is wall clock measured from the timeline stream.
  const hasLiveTurn =
    clock.running ||
    (clock.waitMs ?? 0) + (clock.thinkMs ?? 0) + (clock.outMs ?? 0) + clock.toolMs > 0;
  if (hasLiveTurn) {
    rows.push({
      label: "本轮",
      value: phaseLine(clock.waitMs, clock.thinkMs, clock.outMs, clock.toolMs, fmtSec),
    });
  }

  // The pill's numbers, spelled out: the newest call the store sampled. pi's
  // statusline stamps every call, so this is the same rate the label shows.
  const latest = speed?.latest ?? null;
  if (latest != null) {
    const bits: string[] = [];
    if (latest.tokensPerSecond !== null) bits.push(`${fmtTps(latest.tokensPerSecond)} t/s`);
    bits.push(`首字 ${fmtSec(latest.ttftMs)}`, `输出 ${fmtTokens(latest.output)} tok`);
    if (latest.at !== null) bits.push(fmtClock(latest.at));
    rows.push({ label: "最近", value: bits.join(" · ") });
  }

  // Rates. `speed` carries the measured per-turn and whole-session rates, which
  // only exist where the log timestamps every streamed chunk. The rest have just
  // one call's wall clock, so that single measured rate is what they get.
  if (speed != null) {
    const rates: string[] = [];
    const turnTps = data.turnSpeed?.tokensPerSecond ?? null;
    if (turnTps !== null) rates.push(`本轮输出 ${fmtTps(turnTps)} t/s`);
    if (speed.tokensPerSecond != null) rates.push(`总输出 ${fmtTps(speed.tokensPerSecond)} t/s`);
    if (speed.ttftAvgMs != null) rates.push(`首字均 ${fmtSec(speed.ttftAvgMs)}`);
    if (rates.length > 0) rows.push({ label: "速度", value: rates.join(" · ") });
  } else if (fileTps !== null) {
    rows.push({ label: "速度", value: `${fmtTps(fileTps)} t/s` });
  }

  // Durations: the total first, then only the parts the store measured.
  if (speed != null) {
    const totalMs = speed.modelMs + speed.toolMs;
    const parts: string[] = [`等待首字 ${fmtDur(speed.ttftMs)}`];
    if (speed.thinkMs !== null && speed.outMs !== null) {
      parts.push(`思考 ${fmtDur(speed.thinkMs)}`, `输出 ${fmtDur(speed.outMs)}`);
    } else {
      // No reasoning records (devin, or a log predating them): keep the measured
      // generation window whole instead of splitting it into invented numbers.
      parts.push(`生成 ${fmtDur(speed.decodeMs)}`);
    }
    parts.push(`工具 ${fmtDur(speed.toolMs)}`);
    rows.push({ label: "耗时", value: `总 ${fmtDur(totalMs)} = ${parts.join(" + ")}` });
  } else if (data.timing && data.timing.totalMs > 0) {
    // No per-token timing, but the store still measured these walls and they add
    // up to the total exactly (request + other + tool). `其它` is real time the
    // adapter could not attribute to a model call or a tool (codex has this);
    // leaving it out would print an equation that does not hold.
    const timing = data.timing;
    const parts = [`模型 ${fmtDur(timing.requestMs)}`, `工具 ${fmtDur(timing.toolMs)}`];
    if (timing.otherMs > 0) parts.push(`其它 ${fmtDur(timing.otherMs)}`);
    rows.push({ label: "耗时", value: `总 ${fmtDur(timing.totalMs)} = ${parts.join(" + ")}` });
  }

  // Usage row: rounds/steps only exist where the store counts them.
  const usage: string[] = [];
  const turns = speed != null && speed.turns > 0 ? speed.turns : data.totals?.turns;
  const steps = speed != null && speed.turns > 0 ? speed.steps : data.totals?.steps;
  if (turns != null || steps != null) usage.push(`${turns ?? 0}轮${steps ?? "?"}步`);
  if (hitText !== null) usage.push(`缓存命中 ${hitText}`);
  if (cost !== null) usage.push(cost);
  if (last) usage.push(`结束 ${fmtClock(last.endedAt)}`);
  if (usage.length > 0) {
    rows.push({ label: "用量", value: usage.join(" · "), color: hitColor(theme, hit) });
  }

  // Thread token total, with the four buckets that make it up. `reasoning` is a
  // subset of output, so it is never added again (that would double count it).
  const totals = data.totals;
  const total = threadTokens(totals);
  if (totals && total !== null) {
    const buckets: string[] = [`输入 ${fmtTokens(totals.input)}`];
    if (totals.cacheRead > 0) buckets.push(`缓存读 ${fmtTokens(totals.cacheRead)}`);
    if (totals.cacheWrite > 0) buckets.push(`缓存写 ${fmtTokens(totals.cacheWrite)}`);
    buckets.push(`输出 ${fmtTokens(totals.output)}`);
    rows.push({ label: "Token", value: `总 ${fmtTokens(total)} = ${buckets.join(" + ")}` });
  }

  return (
    <View style={{ gap: 7, minWidth: 360, maxWidth: 560 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>
        {data.provider} 实时用量
      </Text>
      {rows.map((row) => (
        <Row key={row.label} label={row.label} value={row.value} color={row.color} theme={theme} />
      ))}
    </View>
  );
}

export function UsageDetails(props: PluginButtonContentProps) {
  const agentId = props.context === "agent" ? props.agentId : "";
  const { data } = useLiveUsage(agentId);
  const clock = useTurnClock(agentId);
  if (agentId.length === 0) return null;
  if (!data) {
    return <Text style={{ color: props.theme.colors.foregroundMuted }}>读取中…</Text>;
  }
  if (!data.supported) {
    return (
      <View style={{ gap: 6 }}>
        <Text style={{ color: props.theme.colors.foreground }}>实时用量</Text>
        <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 12 }}>{data.reason}</Text>
      </View>
    );
  }
  return <Details data={data} theme={props.theme} clock={clock} />;
}
