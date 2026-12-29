# Side Chat

English | [中文](side-chat.zh.md)

Side Chat is a product interaction for opening an ordinary, independent main session from the right-side workbench. There is no new session type in the engine, and it uses neither forking nor a subagent parent-child relationship. The product records the workbench a side chat belongs to, for source locating and for resource cleanup at archive time.

## Opening, first send, and closing

The "Side chat" entry on a blank new tab converts the current tab in place. Opening shows only the welcome content and the existing composer; it creates no Session, reads no background, and calls no model. Multiple side chats can coexist.

The first send creates an ordinary Session directly and delivers the first message; the source background and the default configuration are copied by the server within that creation request. As soon as the creation receipt arrives, the real Session ID and the main Agent ID are bound, without waiting for the first message to send successfully. Subsequent messages use the side chat's own identity, configuration, and input, and the existing chat rendering and subscription capabilities; the source background is not read again.

A local panel that has neither sent nor started creation closes directly, with no delete-session confirmation. When a side chat that has already been created is closed, permanent deletion is confirmed; a creation that succeeded but whose first send failed also belongs to this category. While the creation request is in flight, its response is lost, or the outcome is unclear, the fixed operation identity is kept, and the absence of a Session ID cannot be taken as proof that the server did not create it.

After an existing side chat is confirmed for closing, the engine first archives it and winds down execution, then it is permanently deleted, and the tab is removed only after confirmation succeeds. Cancelling the confirmation, or a failure at any step, keeps the panel and the retry entry. If archiving succeeded but deletion failed, further sending is forbidden; a session that has already stopped cannot be restored to a normally chattable state.

Hiding the tab, collapsing the workbench, switching sessions, unmounting the component, or quitting the app does not mean an explicit close and triggers no deletion. During navigation, the current run's creation and send intents and the drafts needed for recovery are kept; a Session that has been created can still be entered through the ordinary session catalog.

## Product interface and background

```text
POST /api/sessions/create
{ side_chat_source: { session_id }, side_chat_captured?: { model_id?, thinking?, runtime_overrides? }, ...普通创建字段 }
```

Opening the panel makes no API call at all; the first send is simply an ordinary creation. `side_chat_source` declares the source main session, and `side_chat_captured` carries the model, thinking level, permissions, and working-directory selections the panel had at that moment (types are in the shared [side-chat.ts](../contracts/side-chat.ts)). The frontend uses fixed creation and send request IDs; retries of the same creation request converge idempotently in the engine by request_id, and the identity is not changed during failure retries.

The background comes from the engine context read surface's `contextEntries`; it is not reassembled from UI cards, debug entries, or the provider's native `wire`. It contains only the committed active context, keeps the summary, and excludes the unread Inbox and streaming work-in-progress; reading it does not pause the source run.

**The original background text never leaves the product backend.** After validating the owner, connection, and source binding, the creation route reads the source context on the spot on the server, cleans it and pairs tool results, and hands the background straight to the engine's `createSessionNext`; for `side_chat_source` it rejects any client-supplied `background_messages` and `metadata` (server metadata such as the source anchor is computed by the copy process). If no message is sent, no background copy, ticket, or pending state exists. The copied background sets no byte limit of its own: as with ordinary product JSON, its size is governed by the engine's context stage at model entry and compaction, so a long source session may make the side chat compact on its first turn. The creation request, the frontend cache, logs, and DevTools never carry the model's background text.

The product pairs kernel assistant `tool_calls` with the immediately following, contiguous `role: "tool"` result segments, filling in only the missing results:

```ts
{
  role: "tool",
  tool_call_id: call.id,
  tool_name: call.name,
  content: "This tool call had no committed result in the copied source context. Its outcome is unknown.",
  outcome: "unknown",
}
```

Existing results are kept as they are; duplicate IDs, mismatched names, cross-batch, or orphaned results are rejected from continuing. Filling in does not mean the tool succeeded or failed, and historical tools are not rerun. Afterwards a side-chat note visible to the model is appended, containing the source Session/Agent ID and instructing it not to dispatch or operate subagents, and finally exactly one canonical background boundary is kept.

Each time input is sent to a registered side chat, the backend appends `permission.rules` on top of the selected permission mode and custom rules. The rules cover `DispatchSubagent`, `SendSubagentMessage`, `ListSubagents`, and `SubagentStatus`. Once a call hits a rule, the engine refuses it directly and writes the rule's `reason` into the tool result and the rejection record. The side chat uses the ordinary session's tool list and subagent definitions; `WaitMailbox` can be used to wait for the side chat's own background tasks.

## Identity and configuration

The source and the new Session use the same main Agent ID, persona definition, and reusable product configuration, while the Session IDs are independent. The one-time source reference at creation is validated by the product backend for owner, connection, and source binding; it does not trust the client to specify an arbitrary Agent ID, and the source does not enter the engine's parent-child relationship.

When the local side chat panel opens, the frontend copies the main session's model ID, thinking level, permission mode key, and working-directory configuration once. The side chat input area offers model, thinking-level, and permission selections. The working directory afterwards uses the side chat's own configuration.

From then on everything follows ordinary session logic: the selector maintains its own to-be-sent values, each message captures the full model, thinking level, permissions, and workspace input, the server interprets them against the latest product configuration at the time, and the running state is echoed through the side chat's own Session/Agent. Model or permission fields MUST NOT be used only for display yet omitted in the continuation request; changing one option should not reset the other options to the global defaults.

For example, if the main composer selects "Full access", the side chat initialization also selects "Full access"; the rules that this Key currently resolves to are not required to be the same as the rules of some past turn of the source. No source-history permission snapshot is saved here, no configuration binding is established, and no configuration ledger or engine configuration-clone interface is added.

Models, personas, resources, and rules are resolved from the current product catalog. The running cwd, resource scanning, environment reminders, and the resource binding of a new session can all cause prefix differences, and fully consistent caching is not promised. When the current selection is invalid or the chosen model is unavailable, the ordinary session's validation and error flow applies; it is not silently replaced with another selection.

## Withdrawing unread messages

The side chat reuses the main session's unread-message withdrawal capability. Only user messages still unconsumed in the side chat's own Inbox show "Withdraw to composer"; read messages continue to use edit-to-rewind, and subagents still offer no withdrawal. The withdrawal entry is closed until draft restoration completes, so that uninitialized input does not overwrite saved content.

On click, the message body, images, files, annotations, and compaction intent are captured first, and then the withdrawal API is called with the side chat's own Session ID. Only after a `withdrawn` receipt is the side chat's independent draft tab refilled, keeping the other drafts being typed; on `not_found` or failure the existing draft is kept. The unread state is updated by the Inbox snapshot pushed by the current event stream. Resending uses a new request ID. A late receipt after switching tabs is appended only to the original account's original side chat draft; a side chat that has been permanently closed or cleaned up by archiving is not revived by a late write.

## Source locating and connector

The ordinary Session metadata stores `kind: "side_chat"`, the source Session/Agent ID, and an optional `source_anchor`. The anchor contains the background version, the context entry identity, and the `entry_key / seq / idx / run_id` of a real, committed timeline card.

The engine returns the source background messages and the optional anchor in the same authorized snapshot. The anchor references a real card within or between the most recent three Runs. The product uses the coordinates and card numbering declared by the engine. Context message numbering is opaque, and the anchor is omitted when the current background lacks a locatable card.

"See where it starts" is pinned at the top left of the side chat; the source icon inherits the button text color and stays visible across light and dark themes. Each click first locates precisely by `entry_key / seq / idx / run_id`. When the original entry has been removed or omitted by the display policy (for example a finished `WaitMailbox`), locating the nearest existing committed entry within the same source Session/Agent is allowed: `seq` distance is compared first, then `idx` distance on equal `seq`, and on equal distance the entry ahead is preferred. Unread messages and streaming work-in-progress are not candidates; the fallback only chooses the display target for this time and does not rewrite the metadata or the saved `source_anchor`.

When necessary, history is read in pages by the original anchor coordinates and the details of the related summary run are loaded; the target is chosen only after the candidate range is confirmed, and the nearest entry MUST NOT be judged from the rendered DOM alone or from an answer in a summary. Then the chosen target's own execution block/group is expanded, and after confirming the real target again it is smoothly scrolled to. When there is no locatable committed candidate, a notice is shown; the entry is not hidden and no connector is drawn. After switching tabs, scopes, or hiding the workbench, an old locate request can no longer expand or scroll.

The connector uses a small, layout-free, non-interactive SVG overlay: a theme-colored cubic-Bézier dashed line with layered dots at both ends, light outside and solid inside. It shows for about 3 seconds after a successful locate and then fades out over about 400ms; repeated clicks locate again and reset the display time, and it does not act as a toggle. Under the reduced-motion preference the fade-out animation is cancelled. The actual rectangles at both ends are read, both sides' ancestor scrolling, window and panel resize, and layout/animation changes are listened to, and recomputation is coalesced per RAF. It is not shown when either endpoint is off-screen or the target is disconnected; switching tabs, hiding the workbench, and unmounting clear the connector and its timer immediately, and it does not reappear automatically on return.

## Resource cleanup when archiving a session

Archiving a session closes its entire right-side workbench, not just the current page:

1. Call the engine's archive entry with `closeActive`, winding down the execution, deliveries, and registrations inside that Session.
2. After the engine confirms, commit the product archive. Terminal, browser, and side chat cleanup are independent of one another; a cleanup failure does not reject the archive, shows no error, and does not record an unconfirmed resource as deleted.
3. Single, batch, and background sessions are all cleaned up by the persistent registry. `resource_cleanup` makes the frontend close the archived session's workbench and clears drafts and file instances; only side chats confirmed permanently deleted are listed in the deletion receipt. Unsent drafts are cleaned up locally only.
4. A "Chat archived" notice at the top of the sidebar can be closed or undone. Undo behaves the same as restore from the archive list and restores only the main session of this archive. New browser pages are allowed; old pages, terminals, side chats, and drafts are not restored.

Creation and archiving share the session resource lock. `session_resource_closures` protects lifecycle requests that have not yet completed; a cleanup failure leaves no gate blocking recovery of the main session. `session_side_chats` keeps the unfinished side chat registrations and the confirmed deletion receipts.

### Remove the product reference only when the engine is unavailable

When archiving a main session hits an unreachable engine or a timeout, the product cannot confirm whether the remote side wound down. For both single and batch operations, the product asks whether to remove only from the product, and only for the affected main sessions. Cancel keeps the original catalog entry; after confirmation, the main session, its side chats, terminal registrations, and bindings are removed together within the product database, they no longer appear in the ordinary or archived list, and this is irreversible. This operation sends no remote delete or stop request and does not delete files on devices; the remote task may keep running and incur cost. This confirmation is not shown for a cleanup failure alone.

`POST /api/sessions/remove-reference` uses the product session number and the `removal_confirmation_id` returned by this failure. It is rejected when the current account, binding version, or archive attempt does not match. The returned `removed_side_chat_ids` only means the product reference was removed; it is not a remote deletion receipt.

Engine dependency: `archive(sessionId, undefined, { closeActive: true })` reuses an existing capability of the original engine branch. This product change neither implements nor ports that engine capability. An ordinary archive results in `ARCHIVE_BLOCKED` when there is a running agent, execution ownership, an open delivery, or a background process; the product cannot simulate an atomic wind-down on the outside. Early permanent deletion additionally requires the deployment to allow `allow_archive_delete`.

The database change only updates the product baseline, and tests use a temporary database; existing user profiles are not automatically migrated, rebuilt, or touched.

## Verification

The backend covers background pairing, source identity/connection/configuration declarations, idempotent creation, resource registration and archive races, failure retries, background/metadata over the real SDK → engine HTTP, and the runtime `closeActive` dependency.

The frontend covers workbench multi-instance/binding/restore, unsent close, creation and delivery failures, late receipts, draft/image restore, source precise identity and fallback invalidation, and archive cleanup receipts with persistence failures. The real-browser suite verifies the actual ChatView, locating, and connector geometry. See [Verification](../reference/verification.md) for the entry points.
