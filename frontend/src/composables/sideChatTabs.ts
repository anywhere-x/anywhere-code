import { onScopeDispose, reactive, watch, type Ref } from "vue";
import { sessions, type SessionStatusDocuments } from "../api";
import { onUserScopeReset, userScopeVersion } from "../utils/userScope";
import type { WorkbenchPanel } from "./workbenchPanels";

type Tab = { agentId: string; title?: string; summary?: SessionStatusDocuments["summary"] };
// Side chats are absent from the sidebar. Keep their subscriptions alive while their panels are unmounted.
export const sideChatTabs = reactive(new Map<string, Tab>());
onUserScopeReset(() => sideChatTabs.clear());

export function updateSideStatus(id: string, agent: string, summary: Tab["summary"]) {
  const tab = sideChatTabs.get(id);
  if (!tab || tab.agentId !== agent || (summary && tab.summary && summary.rev < tab.summary.rev)) return;
  tab.summary = summary;
}

function trackTitle(id: string, tab: Tab) {
  const scope = userScopeVersion();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const current = () => scope === userScopeVersion() && sideChatTabs.get(id) === tab;
  async function loadTitle(attempt = 0) {
    if (!current()) return;
    try {
      const { item, title_pending } = await sessions.metadata(id);
      if (!current() || item.id !== id || item.agent_id !== tab.agentId) return;
      tab.title = item.title || undefined;
      if (!title_pending) return;
    } catch {
      if (!current() || attempt >= 3) return;
    }
    timer = setTimeout(() => void loadTitle(attempt + 1), 1000);
  }
  void loadTitle();
  return () => {
    clearTimeout(timer);
    if (current()) sideChatTabs.delete(id);
  };
}

export function useSideChatTabs(panels: Readonly<Ref<readonly WorkbenchPanel[]>>, refresh: () => void) {
  const subscriptions = new Map<string, () => void>();
  onScopeDispose(() => subscriptions.forEach(stop => stop()));
  watch(() => panels.value.flatMap(panel =>
    panel.kind === "side-chat" && panel.sessionId && panel.agentId ? [[panel.sessionId, panel.agentId] as const] : [],
  ), bindings => {
    const active = new Map(bindings);
    for (const [id, stop] of subscriptions) {
      if (active.has(id) && sideChatTabs.get(id)?.agentId === active.get(id)) continue;
      stop();
      subscriptions.delete(id);
    }
    let added = false;
    for (const [id, agentId] of active) {
      if (subscriptions.has(id)) continue;
      const tab = reactive<Tab>({ agentId });
      sideChatTabs.set(id, tab);
      subscriptions.set(id, trackTitle(id, tab));
      added = true;
    }
    if (added) refresh();
  }, { immediate: true });
}
