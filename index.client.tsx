import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import type { PaseoAgent } from "@getpaseo/client";
import { createPillIcon, UsageDetails } from "./client/pill.tsx";

/**
 * Two composer pills per open agent: speed (`182 t/s · 首字 0.8s`) and thread
 * usage (`缓存39% · 115k`). Paseo caps a pill at 160px (~90px of text), so four
 * numbers on one pill would ellipsize; two adjacent pills keep all of them
 * readable. Both pills are dsh-aware: for other providers the daemon answers
 * `supported: false`, the speed pill shows "–" instead of pretending there is
 * data, and the usage pill stays hidden.
 */
export default function contribute(client: PluginClientContext) {
  let disposed = false;
  let subscription: { release(): Promise<void> } | null = null;
  const pills = new Map<
    string,
    { workspaceId: string; speed: PluginButtonRegistration; usage: PluginButtonRegistration }
  >();

  const remove = (agentId: string) => {
    const entry = pills.get(agentId);
    entry?.speed.remove();
    entry?.usage.remove();
    pills.delete(agentId);
  };

  const upsert = (agent: PaseoAgent) => {
    if (disposed) return;
    const workspaceId = agent.workspaceId;
    if (!workspaceId || agent.status === "closed" || agent.archivedAt) {
      remove(agent.id);
      return;
    }
    if (pills.get(agent.id)?.workspaceId === workspaceId) return;
    remove(agent.id);

    const speedRef: { handle: PluginButtonRegistration | null } = { handle: null };
    const usageRef: { handle: PluginButtonRegistration | null } = { handle: null };
    speedRef.handle = client.addComposerPill({
      id: `live-usage-${agent.id}`,
      workspaceId,
      agentId: agent.id,
      button: {
        title: "实时用量",
        icon: createPillIcon(
          () => speedRef.handle,
          agent.id,
          "speed",
          () => usageRef.handle,
        ),
        label: "…",
        behavior: { kind: "popover", Content: UsageDetails },
      },
    });
    usageRef.handle = client.addComposerPill({
      id: `live-usage-thread-${agent.id}`,
      workspaceId,
      agentId: agent.id,
      button: {
        title: "线程用量",
        icon: createPillIcon(() => usageRef.handle, agent.id, "usage"),
        label: "…",
        visible: false,
        behavior: { kind: "popover", Content: UsageDetails },
      },
    });
    pills.set(agent.id, {
      workspaceId,
      speed: speedRef.handle,
      usage: usageRef.handle,
    });
  };

  void (async () => {
    try {
      const directory = await client.paseo.agents.list({ subscribe: {}, page: { limit: 200 } });
      if (disposed) {
        await directory.subscription?.release().catch(() => undefined);
        return;
      }
      subscription = directory.subscription ?? null;
      for (const { agent } of directory.entries) upsert(agent);
      directory.subscription?.subscribe({
        snapshot: ({ entries }) => {
          if (!disposed) for (const { agent } of entries) upsert(agent);
        },
        update: (message) => {
          if (disposed || message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") upsert(update.agent);
          else remove(update.agentId);
        },
        error: (error) => console.error("live-usage: catalog subscription failed", error),
      });
    } catch (error) {
      console.error("live-usage: failed to list agents", error);
    }
  })();

  return async () => {
    disposed = true;
    for (const agentId of [...pills.keys()]) remove(agentId);
    await subscription?.release().catch(() => undefined);
  };
}
