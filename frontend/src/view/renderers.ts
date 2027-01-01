/**
 * Product-side entry renderers: **five content categories + run boundaries**; they build structure only, with no styles.
 *
 * The skeleton calls only these two functions:
 *   - `renderContentItem(item, host)`: user message / thinking / answer / tool card / reminder / unrecognized;
 *   - `renderRunBoundary(item, host)`: the run's start and end (including action buttons).
 *
 * Every "what to show" decision comes from `entryViews` / `panelViews` (pure functions, unit-testable); this file only
 * puts them into the DOM and writes `data-role` / `data-hv-*` for CSS to hook onto.
 */

import { computed, h, ref, unref, watchEffect, type Component, type FunctionalComponent, type Ref } from "vue";
import type { InlineResendImages, UserMessageAttachmentTarget, UserMessageEditIntent } from "../components/chat/UserMessageEditor.vue";
import { sessionsCache } from "../caches/resources";
import { userScopeVersion } from "../utils/userScope";
import { sessions as sessionApi, files as filesApi, type MessageItem } from "../api";
import { attachmentBlocksOf, fileBlocksOf, imageAttachmentsOf, toShellView, toFileView, toToolCallView } from "./contentAdapter";
import type { RunItem as TimelineRun } from "./items";
import type { SubagentView } from "../services/timeline/viewTypes";

import type { SkeletonAction, TimelineNode } from "@anywhere-x/conversation-skeleton";
import { createPin } from "@anywhere-x/conversation-skeleton";
import type { RunFootView } from "./panelViews";
import RunUsagePopover from "../components/chat/RunUsagePopover.vue";
import { t } from "../composables/useLocale";
import { useMarkdownFileHandlers } from "../composables/useMarkdownFileHandlers";
import type { RenderProvides } from "./vueRender";
import type { SubagentDispatchView } from "../components/chat/toolCallView";
import MarkdownRenderer from "../components/chat/MarkdownRenderer.vue";
import LoadingStatus from "../components/chat/LoadingStatus.vue";
import ToolApprovalFrame from "../components/chat/ToolApprovalFrame.vue";
import { aiApprovalView } from "./aiApprovalView";
import type { ToolCallItem as ToolCallNode } from "./items";
import ThinkingBlock from "../components/chat/ThinkingBlock.vue";
import ToolCallItem from "../components/chat/ToolCallItem.vue";
import BashCard from "../components/chat/toolcards/cards/BashCard.vue";
import WriteCard from "../components/chat/toolcards/cards/WriteCard.vue";
import EditCard from "../components/chat/toolcards/cards/EditCard.vue";
import RunFileChangesCard from "../components/chat/RunFileChangesCard.vue";
import type { RunFileChangesItem } from "./runFileChanges";
import { patchFileEntryOf } from "./patchEntries";
import ReadCard from "../components/chat/toolcards/cards/ReadCard.vue";
import ListCard from "../components/chat/toolcards/cards/ListCard.vue";
import GlobCard from "../components/chat/toolcards/cards/GlobCard.vue";
import GrepCard from "../components/chat/toolcards/cards/GrepCard.vue";
import CopyFileCard from "../components/chat/toolcards/cards/CopyFileCard.vue";
import SwitchWorkspaceCard from "../components/chat/toolcards/cards/SwitchWorkspaceCard.vue";
import ChangeDirectoryCard from "../components/chat/toolcards/cards/ChangeDirectoryCard.vue";
import SkillCard from "../components/chat/toolcards/cards/SkillCard.vue";
import WaitMailboxCard from "../components/chat/toolcards/cards/WaitMailboxCard.vue";
import ShellTaskListCard from "../components/chat/toolcards/cards/ShellTaskListCard.vue";
import ShellTaskKillCard from "../components/chat/toolcards/cards/ShellTaskKillCard.vue";
import DispatchSubagentCard from "../components/chat/toolcards/cards/InheritedDispatchSubagentCard.vue";
import SendSubagentMessageCard from "../components/chat/toolcards/cards/SendSubagentMessageCard.vue";
import SendParentMessageCard from "../components/chat/toolcards/cards/SendParentMessageCard.vue";
import StopSubagentCard from "../components/chat/toolcards/cards/StopSubagentCard.vue";
import ListSubagentsCard from "../components/chat/toolcards/cards/ListSubagentsCard.vue";
import SubagentStatusCard from "../components/chat/toolcards/cards/SubagentStatusCard.vue";
import InboxMessageCard from "../components/chat/InboxMessageCard.vue";
import CompactionCard from "../components/chat/CompactionCard.vue";
import McpSourceWarning from "../components/chat/McpSourceWarning.vue";
import { isInboxNotice } from "../components/chat/inboxMessageView";
import UserMessageBubble from "../components/chat/UserMessageBubble.vue";
import UserMessageEditor from "../components/chat/UserMessageEditor.vue";
import UserImageGallery from "../components/chat/UserImageGallery.vue";
import { messageAnnotationImages } from "../utils/browserAnnotations";
import ChatIcon from "../components/chat/ChatIcon.vue";
import { iconSvg } from "../icons/svg";
import { hostsVueComponent, renderVueComponent } from "./vueRender";
import {
  answerView,
  noticeView,
  thinkingView,
  unknownView,
  userMessageView,
} from "./entryViews";
import { clockLabel, formatElapsed, isRoutineStopNote, runElapsedMs, runFootView, runHeadView, runStopNote } from "./panelViews";
import { serverNow } from "../utils/serverClock";

/** Context the renderers need (product-side decisions: how actions are dispatched, the current device, etc.). */
export interface RenderContext {
  htmlAnswers?: import("./htmlAnswer").HtmlAnswers;
  sessionId?: string;
  /** Full reactive snapshot, including completed agents whose replies remain in history. */
  subagents?: Readonly<Ref<SubagentView[]>>;
  currentDeviceId?: string | Readonly<Ref<string | undefined>>;
  /** Dispatch an action (the consumer decides which actions exist and how they are presented). */
  onAction?(action: SkeletonAction): void | Promise<void>;
  /** Fork is a host capability; independent Side Chats explicitly turn it off. */
  allowFork?: boolean;
  /** Entries of one run (for run-head summaries such as "N tools"). */
  runItems?(runKey: string): TimelineNode[];
  /**
   * Render the **action area** at the tail of a run block.
   *
   * This layer only supplies "what this round can do right now" (`canRewind/canFork` in `RunFootView`); it does **not
   * decide** button copy, icons, or order — that is the consumer's interaction design. Without this hook, no buttons are
   * shown.
   */
  renderRunActions?(view: RunFootView, host: HTMLElement): void;
  /** Get the final answer text of a run (for the copy button). */
  answerTextOf?(runId: string): string;
  /**
   * Session-level injection: entry components are **standalone mount roots** (`renderVueComponent`) that cannot see the
   * provides of the page component tree, so the consumer must hand them down and they are provided once more (see
   * `vueRender.ts`). Without it entries still render, and features that depend on these injections fall back to their own
   * branches.
   */
  provides?: RenderProvides;
  /** Tool card "open subagent detail" click (dispatch / send cards): the destination belongs to the consumer (the right panel). */
  onSubagentOpen?(view: SubagentDispatchView): void;
  /**
   * Intent context for editing and resending a user message (the same state as the bottom composer).
   * **It must be a ref**: the skeleton repaints the whole row only when the node rev changes, so plain value changes never
   * reach an already mounted editor; a ref lets the editor stay reactive (switch the model at the bottom and it switches
   * here too). Without it the edit button does not appear (read-only views such as the initial task in the subagent
   * detail).
   */
  editIntent?: Ref<UserMessageEditIntent | null>;
  /** In-flight query for edit-resend (entry key → whether that message is being resent). */
  editingRequestIds?: { of(entryKey: string): Ref<boolean> | null };
  /** Edit-resend: the host performs "rewind to before this message + resend" (the transaction lives in the host). */
  onResend?(entryKey: string, text: string, attachments: InlineResendImages): void;
  /** Intent change inside the editor (the same processing chain as the bottom composer). */
  onEditIntentChange?(kind: "model" | "thinking" | "permission", value: string): void;
  /** Keep reactive host authorization across cached rows; a callback alone never grants withdrawal. */
  allowInboxWithdraw?: boolean | Readonly<Ref<boolean>>;
  withdrawingRequestIds?: { of(requestId: string, entryKey: string): Ref<boolean> | null };
  onWithdraw?(requestId: string, entryKey: string): void | Promise<void>;
  /** File chooser result belongs to the explicit editor target. */
  onEditAttach?(target: UserMessageAttachmentTarget): void;
}

/** Tool components keep a string prop; the source context ref is read inside the Vue render scope so already expanded content follows the effective device. */
const ToolWithDeviceContext: FunctionalComponent<{
  target: Component;
  targetProps: Record<string, unknown>;
  currentDeviceId: RenderContext["currentDeviceId"];
}> = (props) => h(props.target, { ...props.targetProps, currentDeviceId: unref(props.currentDeviceId) });

/**
 * Built-in tool → custom card component map (registered in one place; the predicate list lives in
 * `toolcards/registry.ts`). Bash/Write/Edit wrap the existing ShellCard/FileActionCard (different input shapes, separate
 * branches); the other 19 share ToolCall props.
 */
const BUILTIN_CARD_COMPONENTS: Readonly<Record<string, Component>> = {
  read: ReadCard,
  list: ListCard,
  glob: GlobCard,
  grep: GrepCard,
  copyfile: CopyFileCard,
  switchworkspace: SwitchWorkspaceCard,
  changedirectory: ChangeDirectoryCard,
  skill: SkillCard,
  waitmailbox: WaitMailboxCard,
  shelltasklist: ShellTaskListCard,
  shelltaskkill: ShellTaskKillCard,
  dispatchsubagent: DispatchSubagentCard,
  sendsubagentmessage: SendSubagentMessageCard,
  sendparentmessage: SendParentMessageCard,
  stopsubagent: StopSubagentCard,
  listsubagents: ListSubagentsCard,
  subagentstatus: SubagentStatusCard,
};

function node(tag: string, text?: string, data: Record<string, string | undefined> = {}): HTMLElement {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  for (const [name, value] of Object.entries(data)) {
    if (value !== undefined) element.setAttribute(`data-${name}`, value);
  }
  return element;
}

/** Content entry: dispatched by kind (the skeleton does not know kind values; this layer does). */
export function renderContentItem(item: TimelineNode, host: HTMLElement, context: RenderContext = {}): (() => void) | void {
  // A component from the previous pass is still mounted on the host = this is an in-place update: Vue patches the DOM, so it must not be emptied
  if (!hostsVueComponent(host)) host.replaceChildren();
  switch (item.kind) {
    case "runFileChanges":
      return renderVueComponent(RunFileChangesCard, { files: (item as RunFileChangesItem).files }, host, undefined, context.provides);
    case "fork": {
      const divider = node("div", undefined, { role: "fork-divider" });
      divider.className = "fork-divider";
      const link = node("button", t("view.renderers.forkDivider"), {}) as HTMLButtonElement;
      link.type = "button";
      link.addEventListener("click", (event) => {
        event.stopPropagation();
        void context.onAction?.({ type: "openForkSource", sessionId: item.sourceSessionId, toSeq: item.copiedToSeq });
      });
      divider.append(link);
      host.append(divider);
      return;
    }
    case "userMessage": {
      const view = userMessageView(item as never);
      /**
       * Placeholder node (**unread** projection: the message has reached the inbox and this round's run has not started
       * yet): no `input.received` card exists in the timeline for its blocks, so body and attachments come from the inbox
       * snapshot (the `pendingUser` projection carries `attachments`). A real card that has been read carries `unread` as
       * undefined → its attachments come from the engine entry payload; both go through the same triage and rendering.
       */
      const unread = item.unread === true;
      /**
       * User message inside a run panel (has a `runKey`, not lifted out of the block by `liftTrigger`): no edit button.
       * (The pin bar is unconditional now — see the pin comment below; only editing is gated here.)
       *
       * - edit-resend = rewind to before the run this message belongs to + resend (`handleResend`'s `rewindToSeq` only
       *   recognizes run boundaries). An in-block message is not this round's triggering input, rewinding cannot delete it,
       *   and resending would only create an extra message out of nowhere — the semantics do not hold, so the button must
       *   not appear.
       *
       * The predicate uses data (`runKey`), not the DOM: `liftTriggerInputs` deletes `runKey` when lifting triggering input
       * out of a block, so "a userMessage with a runKey" is exactly "folded inside the Run panel", independent of render
       * timing.
       */
      const inRunBlock = typeof item.runKey === "string" && item.runKey.length > 0;
      /** Attachment triage: images go to the gallery above, the rest become file chips in the body. */
      const allImages = imageAttachmentsOf(view.attachments ?? []);
      const blocks: MessageItem["blocks"] = [
        ...(view.text.text ? [{ type: "text" as const, text: view.text.text }] : []),
        ...fileBlocksOf(view.attachments ?? []),
      ];
      /**
       * User message structure:
       * `user-msg > user-msg-main > (user-msg-body > msg-bubble > UserMessageBubble) + user-avatar`.
       *
       * What `UserMessageBubble` receives is `msg` (the blocks shape), not plain text: only then do **attachments and inline
       * references** such as files/skills/elements/content ranges go through its own chip rendering (`FileTypeIcon` + click
       * to open) instead of being flattened into one line of text. Image attachments do not go into blocks — they appear as
       * a thumbnail gallery above the bubble (`UserImageGallery`).
       */
      const msg = {
        message_id: item.key,
        metadata: item.metadata,
        compactionIntent: item.compactionIntent === true,
        blocks: [
          ...(view.text.text ? [{ type: "text", text: view.text.text }] : []),
          ...attachmentBlocksOf(view.attachments ?? []),
        ],
      } as never;
      const annotationImages = messageAnnotationImages(msg);
      const images = allImages.filter((_image, index) => !annotationImages[index]?.annotation);
      const bubbleMsg = {
        message_id: item.key,
        metadata: item.metadata,
        // Annotation hover resolves from actual attachments via #imgN tokens.
        blocks: (msg as MessageItem).blocks.some(b => b.type === "text" && b.text.includes("@annotation[#img")) ? (msg as MessageItem).blocks : blocks,
        compactionIntent: item.compactionIntent === true,
      };

      const row = node("div", undefined, { role: "user-msg" });
      row.className = "msg user-msg";
      if (bubbleMsg.compactionIntent) row.setAttribute("data-compaction-intent", "true");
      if (unread) row.setAttribute("data-unread", "true");
      row.setAttribute("role", "group");
      if (!unread) row.setAttribute("aria-label", t("view.renderers.userMessage"));
      /**
       * Pin bar (user message version): the same selector and structure as the skeleton's [data-hv="pin"] (absolute, out of
       * the document flow, non-interactive); it only extends the ancestor scroll container's scrollHeight downward — when
       * scrolled to the bottom the user message rests in the upper part of the viewport instead of hugging the top.
       *
       * Its height uses its own variable `--user-msg-pin-h` (host policy: conversation area height × 0.65 — the composer
       * no longer overlays the timeline, so the pin only needs a modest lead, no covered-area compensation), with a 180px
       * fallback matching the skeleton pin. The host can style it separately via [data-owner="user"].
       *
       * Every user message carries this pin unconditionally, including one folded inside a Run panel: the pin only inflates
       * the scroll envelope and never enters the layout flow, so it does not push blank space into the block. (Editability
       * is still gated by `inRunBlock` below — only the pin is unconditional.)
       */
      const pin = node("div", undefined, { role: "user-msg-pin" });
      pin.className = "user-msg-pin";
      pin.setAttribute("data-hv", "pin");
      pin.setAttribute("data-owner", "user");
      pin.setAttribute("aria-hidden", "true");
      pin.style.height = "var(--user-msg-pin-h, 180px)";
      row.append(pin);
      // Even an unread message with unsupported content needs the footer that shows its status.
      const hasContent = blocks.length > 0 || images.length > 0 || bubbleMsg.compactionIntent;
      if (!hasContent && !unread) {
        row.append(node("div", t("view.renderers.emptyMessage"), { role: "empty" }));
        host.append(row);
        return;
      }
      const main = node("div", undefined, { role: "user-msg-main" });
      main.className = "user-msg-main";
      const body = node("div", undefined, { role: "user-msg-body" });
      body.className = "user-msg-body";
      const avatar = node("div", undefined, { role: "user-avatar" });
      avatar.className = "user-avatar";

      /**
       * Edit-resend availability: the edit button appears only when the host supplied the intent context and the resend
       * callback (read-only hosts such as the subagent detail show nothing); an unread placeholder (the message has not been
       * consumed yet) cannot be edited either — it has no engine coordinates, so there is nothing to rewind to. A message
       * inside a Run panel is likewise not editable (rewinding only recognizes run boundaries, see `inRunBlock` above).
       */
      const requestId = (item as { requestId?: string }).requestId;
      const sentAt = (item as { sentAt?: number }).sentAt;
      const canEdit = Boolean(context.editIntent && context.onResend && !unread && !inRunBlock
        && typeof requestId === "string" && requestId.length > 0);

      const disposes: Array<() => void> = [];
      if (unread) {
        disposes.push(watchEffect(() => row.setAttribute("aria-label", t("view.renderers.unreadUserMessage"))));
      }
      const timeNow = ref(new Date());
      const refreshTime = () => { timeNow.value = new Date(); };
      row.addEventListener("mouseenter", refreshTime);
      row.addEventListener("focusin", refreshTime);
      disposes.push(() => {
        row.removeEventListener("mouseenter", refreshTime);
        row.removeEventListener("focusin", refreshTime);
      });
      /**
       * Bubble + action row (copy/edit) is handed wholesale to `UserMessageEditor`: switching to edit mode (bubble ⇄ inline
       * composer) is its own view state machine.
       *
       * - the bubble is injected through the **#bubble slot** (`renderVueComponent`'s slots parameter): `UserMessageBubble`
       *   stays an independently mounted Vue component; the slot only places it inside the editor's bubble frame, so it shows
       *   and hides with the editor when the mode switches.
       * - intent and in-flight state are handed down as **refs** (`editIntent` / `editingRequestIds` are reactive references
       *   held by the host): the skeleton repaints the whole row only when the node rev changes, so later changes to plain
       *   value props never arrive here; only refs let the editor follow the session intent.
       */
      const editor = node("div", undefined, { role: "user-msg-editor" });
      editor.className = "user-msg-editor";
      // Only metadata-only messages can point at an individual sender agent.
      const legacySender = view.source ? undefined : (item.metadata as { anywhere_source?: { session_id: string; agent_id: string; kind: string } })?.anywhere_source;
      const sender = view.source ?? legacySender;
      const senderId = sender?.kind === "anywhere_code" && typeof sender.session_id === "string" ? sender.session_id : undefined;
      const cachedSender = computed(() => senderId ? sessionsCache.items.value.find(session => session.id === senderId) : undefined);
      const senderInfo = ref<{ title: string | null; agent_id: string; side_chat_host_id?: string }>();
      if (senderId && !cachedSender.value) {
        const scope = userScopeVersion();
        let alive = true;
        disposes.push(() => { alive = false; });
        void sessionApi.metadata(senderId).then(({ item }) => {
          if (alive && scope === userScopeVersion() && item.id === senderId && !item.archived) senderInfo.value = item;
        }).catch(() => { /* Deleted or unavailable sources keep the generic label. */ });
      }
      const senderChild = computed(() => {
        const main = (cachedSender.value ?? senderInfo.value)?.agent_id;
        return main && legacySender?.agent_id && main !== legacySender.agent_id ? legacySender.agent_id : undefined;
      });
      disposes.push(renderVueComponent(UserMessageEditor, {
        msg,
        senderSource: view.source,
        fromCard: !!view.htmlReply,
        senderTitle: computed(() => {
          if (senderInfo.value?.side_chat_host_id) return t("chat.sideChat.title");
          if (senderChild.value) return t("chat.subagent.entryLabel");
          return (cachedSender.value ?? senderInfo.value)?.title || t("composables.desktopNotify.untitledSession");
        }),
        onOpenSource: (sessionId: string) => context.onAction?.({ type: "openMessageSource", sessionId, childId: senderChild.value }),
        unread,
        editable: canEdit,
        copyable: hasContent,
        hasImageGallery: images.length > 0,
        sentAt: typeof sentAt === "number" ? sentAt : null,
        timeNow,
        onRevealTime: refreshTime,
        withdrawable: computed(() => Boolean(unref(context.allowInboxWithdraw) === true && unread && requestId && context.onWithdraw)),
        ...(unread && requestId && context.onWithdraw ? {
          withdrawing: context.withdrawingRequestIds?.of(requestId, item.key) ?? null,
          onWithdraw: () => context.onWithdraw?.(requestId, item.key),
        } : {}),
        intent: context.editIntent ?? null,
        ...(canEdit && requestId
          ? { sending: context.editingRequestIds?.of(item.key) ?? null }
          : {}),
        sessionId: context.sessionId ?? null,
        ...(canEdit && requestId ? {
          onResend: (text: string, attachments: InlineResendImages) => context.onResend?.(item.key, text, attachments),
        } : {}),
        ...(context.onEditIntentChange ? {
          "onUpdate:modelId": (id: string) => context.onEditIntentChange?.("model", id),
          "onUpdate:thinking": (mode: string) => context.onEditIntentChange?.("thinking", mode),
          "onUpdate:permission": (mode: string) => context.onEditIntentChange?.("permission", mode),
        } : {}),
        ...(context.onEditAttach ? { onAttach: (target: UserMessageAttachmentTarget) => context.onEditAttach?.(target) } : {}),
      }, editor, () => ({
        bubble: () => hasContent ? h(UserMessageBubble, { msg: bubbleMsg, htmlReply: view.htmlReply }) : t("view.renderers.emptyMessage"),
      }),
      // 气泡内的文件 chip 点击要联动文件面板：独立挂载根看不到页面 provide，必须显式传总线
      context.provides,
      ));
      // The avatar reuses the current ChatIcon
      disposes.push(renderVueComponent(ChatIcon, { name: "user" }, avatar));

      // Images occupy their own row above the bubble/avatar row. Image height and wrapping
      // must not move the avatar away from the text bubble it belongs to.
      if (images.length) {
        const gallery = node("div", undefined, { role: "user-msg-images" });
        gallery.className = "user-msg-images";
        disposes.push(renderVueComponent(UserImageGallery, {
          items: images.map((image, index) => ({
            id: `${image.deviceId}:${image.path}:${index}`,
            name: image.name,
            src: filesApi.get({ deviceId: image.deviceId, path: image.path }),
          })),
          size: "compact",
        }, gallery));
        row.append(gallery);
      }

      body.append(editor);
      main.append(body, avatar);
      row.append(main);
      host.append(row);
      return () => disposes.forEach((dispose) => dispose());
    }
    case "thinking": {
      const view = thinkingView(item as never);
      const { startedAt } = item as { startedAt?: number };
      return renderVueComponent(ThinkingBlock, {
        text: view.text.text, streaming: view.text.streaming, drafting: view.drafting, startedAt, durationMs: view.durationMs,
      }, host);
    }
    case "answer": {
      const view = answerView(item as never);
      return renderVueComponent(MarkdownRenderer, {
        htmlAnswers: context.htmlAnswers, answerId: view.text.streaming ? undefined : item.key,
        content: view.text.text, smooth: view.text.streaming, sessionId: context.sessionId, deviceId: context.currentDeviceId,
        fileHandlers: useMarkdownFileHandlers(),
      }, host, undefined, context.provides);
    }
    case "toolCall": {
      // Every tool revision patches the same Vue root, including ordinary → approval transitions.
      // Returning renderVueComponent's original disposer preserves EntryRegistry's patchable contract.
      const review = aiApprovalView(item as ToolCallNode);
      const renderTool: typeof renderVueComponent = (component, props, target, slots, provides) =>
        renderVueComponent(ToolApprovalFrame, {
          target: component, targetProps: props, targetSlots: slots, review,
        }, target, undefined, { ...provides, subagentDirectory: context.subagents ?? provides?.subagentDirectory });
      /**
       * Mount cards by registry: built-in tools → their own custom cards (registered in one place in
       * `toolcards/registry.ts`), MCP/unknown → ToolCallItem (the generic card). The input adaptation for Bash/Write/Edit
       * (toShellView/toFileView) — the shape conversion before each card wrapper takes over — is still done here, because
       * card components accept only their own props.
       *
       * Tool cards are standalone mount roots: session-level injections (subagent list / dispatch fact table) and the "open
       * subagent detail" event are all handed down explicitly through context — parent-chain provides cannot reach here (see
       * the note in `vueRender.ts`).
       */
      const onOpenSubagent = context.onSubagentOpen;
      const lower = String((item as { name?: string }).name || "").toLowerCase();
      // Bash/Write/Edit: custom cards wrapping the existing ShellCard/FileActionCard; input adaptation reuses the two pure
      // functions from contentAdapter (shape conversion, not a decision).
      if (lower === "bash") {
        return renderTool(BashCard, { shell: toShellView(item), currentDeviceId: unref(context.currentDeviceId) }, host, undefined, context.provides);
      }
      // Every patch is already one item per file, so each of them is a row of its own, exactly like a single edit.
      if (patchFileEntryOf(item) || lower === "write" || lower === "edit") {
        return renderTool(lower === "write" ? WriteCard : EditCard, { file: toFileView(item) }, host, undefined, context.provides);
      }
      const card = BUILTIN_CARD_COMPONENTS[lower];
      if (card) {
        // Custom cards for built-in tools: uniform ToolCall props (including the workspaces declaration).
        const toolCall = toToolCallView(item);
        return renderTool(
          ToolWithDeviceContext,
          {
            target: card,
            currentDeviceId: context.currentDeviceId,
            targetProps: {
              toolCall,
              sessionId: context.sessionId,
              ...(onOpenSubagent
                ? { onOpenSubagent: (view: SubagentDispatchView) => onOpenSubagent(view) }
                : {}),
            },
          },
          host,
          undefined,
          context.provides,
        );
      }
      const toolCall = toToolCallView(item);
      return renderTool(
        ToolCallItem,
        {
          toolCall,
          sessionId: context.sessionId,
          currentDeviceId: unref(context.currentDeviceId),
          ...(onOpenSubagent
            ? { onOpenSubagent: (view: SubagentDispatchView) => onOpenSubagent(view) }
            : {}),
        },
        host,
        undefined,
        context.provides,
      );
    }
    case "notice": {
      const view = noticeView(item as never);
      // Transient states (connecting to MCP, thinking, retry countdown) share the status row
      if ((item as { transient?: boolean }).transient) {
        return renderVueComponent(LoadingStatus, { label: view.title || view.noticeKind, detail: view.detail }, host);
      }
      /**
       * Inbox message card (engine `inbox.message`, mapped by the adapter layer to `inbox.<payload.kind>`): subagent results /
       * subagent messages / background process outcomes are all **machine-delivered letters**, rendered with the same row
       * metrics as tool cards into cards that expand in place — the previous raw text had neither a type nor a readable body.
       * Compaction cards follow the same shape (one row, click to expand the summary rendered as
       * markdown); other notices remain raw divs.
       */
      if (isInboxNotice(view.noticeKind)) {
        return renderVueComponent(
          InboxMessageCard,
          { noticeKind: view.noticeKind, title: view.title, detail: view.detail,
            sourceAgentId: view.sourceAgentId, subagents: context.subagents },
          host,
          undefined,
          { ...context.provides, subagentDirectory: context.subagents ?? context.provides?.subagentDirectory },
        );
      }
      if (view.failedSources) {
        return renderVueComponent(
          McpSourceWarning, { title: view.title, sources: view.failedSources }, host,
        );
      }
      if (view.noticeKind === "compaction") {
        return renderVueComponent(
          CompactionCard,
          { outcome: view.outcome ?? "", reason: view.compactionReason, summary: view.summary, archiveUri: view.archiveUri },
          host,
          undefined,
          context.provides,
        );
      }
      host.append(node("div", view.title || view.noticeKind, { role: "notice-title", kind: view.noticeKind }));
      if (view.detail) host.append(node("div", view.detail, { role: "notice-detail" }));
      return;
    }
    default: {
      const view = unknownView(item as never);
      host.append(node("div", `${view.note}（kind=${view.kind}）`, { role: "unknown" }));
    }
  }
}

/** Run boundary: the start shows a summary (title / N tools / running), the end shows duration and actions. */
/** Closing line (R-05): `runStopNote` selects localized status copy while preserving failure details. */

export function renderRunBoundary(
  item: TimelineRun,
  host: HTMLElement,
  context: RenderContext = {},
  part: "start" | "end" = item.outcome ? "end" : "start",
): (() => void) | void {
  host.replaceChildren();
  // The engine has exactly one run card: `part` decides whether this pass paints the "head" or the "tail", so runPhase is no
  // longer used (otherwise the finished round would only ever paint the tail and the head would disappear)
  if (part === "end") {
    /**
     * Tail: the structure copies the original Footer (`.run-footer > .run-footer-summary / .run-footer-actions`) and the
     * styles are copied wholesale from the original component in the page (values unchanged). It is built with plain DOM and
     * does not depend on mounting a component. The footer shows completion time, fork, copy and the usage menu in that order.
     */
    const view = runFootView(item as never);
    const runNode = item as TimelineRun;
    const disposers: Array<() => void> = [];
    host.className = `run-footer run-footer--${view.outcome}`;
    host.dataset.hvTone = view.outcomeTone;

    const note = runStopNote(view);
    const summary = node("div", undefined, {});
    summary.className = "run-footer-summary";
    if (note) {
      /**
       * An icon precedes the note text. Abnormal stops (failure / interruption / early end) take the
       * interrupted glyph in the row's warning colour — color alone is not prominent enough; a routine
       * note (compaction_done, see `isRoutineStopNote`) takes the compaction glyph in the ordinary
       * colour, so a finished compaction never reads as a warning.
       */
      const routine = isRoutineStopNote(view);
      const icon = node("span", undefined, { role: "run-reason-icon" });
      icon.className = "run-footer-note-icon" + (routine ? " run-footer-note-icon--routine" : "");
      disposers.push(renderVueComponent(ChatIcon, { name: routine ? "compaction" : "interrupted" }, icon));
      summary.append(icon);
      const text = node("span", note, { role: "run-reason" });
      text.className = "run-footer-note"
        + (view.outcome === "failed" ? " run-footer-note--failed" : "")
        + (routine ? " run-footer-note--routine" : "");
      // Keep the original producer wording available even when the visible status is localized.
      text.title = view.stopReason?.text ?? "";
      summary.append(text);
    }
    host.append(summary);

    const actions = node("div", undefined, { role: "run-foot-actions" });
    actions.className = "run-footer-actions";

    if (view.endedAtLabel) {
      const at = node("time", view.endedAtLabel, { role: "run-completed-at" });
      at.className = "run-completed-at";
      at.setAttribute("datetime", new Date(view.endedAt! * 1000).toISOString());
      const refreshTime = () => { at.textContent = clockLabel(view.endedAt) ?? ""; };
      host.addEventListener("mouseenter", refreshTime);
      host.addEventListener("focusin", refreshTime);
      disposers.push(() => {
        host.removeEventListener("mouseenter", refreshTime);
        host.removeEventListener("focusin", refreshTime);
      });
      actions.append(at);
    }

    const checkpointId = runNode.forkCheckpointId;
    if (context.allowFork !== false && checkpointId) {
      const wrap = node("span", undefined, { role: "run-action-fork" });
      wrap.className = "run-action-wrap";
      wrap.title = t("view.renderers.forkFromAnswer");
      const btn = node("button", undefined, {}) as HTMLButtonElement;
      btn.className = "run-action";
      btn.type = "button";
      btn.setAttribute("aria-label", t("view.renderers.forkFromAnswer"));
      const icon = node("span", undefined, { role: "run-icon-fork" });
      icon.className = "run-action-icon";
      disposers.push(renderVueComponent(ChatIcon, { name: "fork" }, icon));
      btn.append(icon);
      btn.addEventListener("click", async (event) => {
        event.stopPropagation();
        if (btn.disabled) return;
        btn.disabled = true;
        btn.setAttribute("aria-busy", "true");
        try {
          await context.onAction?.({ type: "forkRun", checkpointId });
        } finally {
          btn.disabled = false;
          btn.removeAttribute("aria-busy");
        }
      });
      wrap.append(btn);
      actions.append(wrap);
    }

    const copyWrap = node("span", undefined, { role: "run-action-copy" });
    copyWrap.className = "run-action-wrap";
    copyWrap.title = t("view.renderers.copyAnswer");
    const copyBtn = node("button", undefined, {}) as HTMLButtonElement;
    copyBtn.className = "run-action";
    copyBtn.type = "button";
    copyBtn.setAttribute("aria-label", t("view.renderers.copyAnswer"));
    const copyIcon = node("span", undefined, { role: "run-icon-copy" });
    copyIcon.className = "run-action-icon";
    // The copy icon uses the same svg asset as ChatIcon, keeping the visuals consistent
    copyIcon.innerHTML = iconSvg("copy");
    copyBtn.append(copyIcon);
    copyBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      const answer = context.answerTextOf?.(runNode.runId ?? "") ?? "";
      if (!answer) return;
      void navigator.clipboard.writeText(answer);
      copyWrap.title = t("view.renderers.copied");
    });
    copyWrap.append(copyBtn);
    actions.append(copyWrap);

    if (runNode.usage) {
      const wrap = node("span", undefined, { role: "run-usage" });
      wrap.className = "run-action-wrap";
      disposers.push(renderVueComponent(RunUsagePopover, { usage: runNode.usage }, wrap));
      actions.append(wrap);
    }

    host.append(actions);
    /**
     * Pin bar: the footer is the last cell of this round, leaving a constant margin below — **exactly the same policy as
     * ordinary entries** (same `createPin`, same owner, same selector `[data-hv="pin"]`, same height variable `--hv-pin-h`),
     * with no special handling; the footer itself is the positioning reference.
     */
    if (!host.style.position) host.style.position = "relative";
    host.append(createPin({ owner: "entry" }, document.createElement("div")));
    return () => disposers.forEach((dispose) => dispose());
  }

  // ---- head: matches the former round work panel — **icon + localized "work duration: X" + expand arrow**
  //      while running: not collapsible, no arrow, shows a localized "working: elapsed" ticking every second
  const run = item as TimelineRun;
  const view = runHeadView(run, context.runItems?.(run.runId ?? "") ?? []);
  const ended = typeof run.outcome === "string" && run.outcome.length > 0;

  host.append(node("span", undefined, { role: "run-icon", tone: view.outcomeTone }));
  if (ended) {
    host.append(node("span", t("view.renderers.workDuration", { duration: formatElapsed(runElapsedMs(run.startedAt, run.endedAt) ?? 0) }), { role: "run-label" }));
    return;
  }
  const label = node("span", t("view.renderers.working"), { role: "run-label" });
  host.append(label);
  const startedAt = run.startedAt;
  if (typeof startedAt !== "number") return;
  const tick = () => { label.textContent = t("view.renderers.workingElapsed", { duration: formatElapsed(serverNow() - startedAt * 1000) }); };
  tick();
  const timer = setInterval(tick, 1000);
  return () => clearInterval(timer);
}
