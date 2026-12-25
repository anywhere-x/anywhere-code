# Dynamic Workbench and Multi-Page Browser

English | [中文](dynamic-workbench.zh.md)

## Interaction rules

The right-side workbench organizes content as one layer of closable resource tabs, and each file resource page keeps its own multi-file tab bar inside. When there are no tabs, expanding the right side creates a real "New tab"; the "＋" at the top always adds a blank new tab and does not open a menu of feature types. The body of a new tab shows only a centered "New panel" heading and the entries for files, side chats, subagents, background processes, the terminal, and the browser, without a path/URL input; the browser entry appears only when the desktop capability is enabled. After an entry is chosen, the current blank tab turns into the corresponding resource; if the singleton already exists, the existing tab is located instead.

When a user has never left a right-side layout record for a new session, the whole right side is collapsed by default and the work panel is not opened automatically; once the user expands it or manually opens any entry, that session's collapsed/expanded preference is restored from the stored record.

| Content | Instance rule | Opened from another entry | Meaning of close |
| --- | --- | --- | --- |
| File resource page | Multiple independent FileViewers, each with its own file tab bar | Files open inside the current or most recently used viewer, and the inner tabs are reused per device and path; only creating a resource page explicitly adds an outer tab | Checks every unsaved file in that viewer and closes after confirmation; cancel keeps it |
| File directory | Each viewer independently selects its device and directory | Changes to the left-side working location do not reset the tree; the tree and Markdown file links open only within the current viewer | Closes that browsing instance |
| Side chat | Multiple independent ordinary main Sessions; nothing is created when the panel opens | Local welcome page and composer; binds the real Session once first-send preparation completes in the background, reusing the existing chat components | Closes directly if nothing was created; closes only after the existing Session is confirmed permanently deleted |
| Subagents | At most one tab per session | Opens or locates the tab and switches to its list or the specified subagent's details | Closes the observation view only; does not stop the subagent |
| Background processes | At most one tab per session | Opens or locates the tab and shows output by full process identity | Closes the observation view only; does not stop the process |
| Terminal | Multiple independent instances, each owning one PTY | An instance restores its own terminal and does not take over other PTYs | Closes the corresponding terminal after server confirmation; on failure the tab is kept |
| Browser | Multiple independent pages in the same session | `tabs.new/get` shows the corresponding tab when the owning session is in the foreground; background sessions do not steal focus | Really closes that page; other pages are kept |

After the last tab is closed, the whole right side collapses; expanding it again creates a new blank tab. Tabs support horizontal scrolling, switching with the keyboard Left/Right/Home/End keys, and closing with Delete or the middle mouse button. Collapsing the workbench does not mean closing resources.

The workbench shows only the content of the currently selected tab. On switching away or collapsing, the panel components for new tabs, files, subagents, side chats, and the browser are unmounted, and the display content of background processes is unmounted. Side chat drafts and submissions are held by state outside the panel, and background processes keep the currently selected record. Closing an inactive file or side chat tab still runs the respective close checks.

Once the engine confirms that execution has wound down, the product commits the archive, then separately attempts to close terminals, pause the browser, and permanently delete the owning side chats. A cleanup failure does not change the archive result and shows no error. The frontend clears the workbench according to the archive receipt and removes only side chats whose deletion is confirmed; undo in the top notice behaves the same as restore from the archive list — it restores the main session only and does not rebuild resources. The side chat configuration copies the main composer's current options only at initialization; afterwards it changes selection, sends, and echoes independently as an ordinary session. Source locating and the non-interactive SVG connector are described in [Side Chat](side-chat.md).

All outer tabs support drag-and-drop reordering, double-click/F2 renaming, and keyboard movement. A custom name belongs to the UI only; the stable instance ID is kept on persistence, and the name does not change files or directories on disk, web page titles, or agent names, nor is it overwritten by automatic titles. Reordering does not change the current selection or unmount resource instances.

Each file resource page is named "File viewer" by default or carries a user-defined name; the inner file tabs show their own file names. The file tree, directory selection, and inner tab selection affect only the current viewer and do not follow later changes to the left-side working location.

When a Markdown directory link in the chat or a file preview is clicked, a target on the same device that is inside the current tree keeps the project root directory, expands level by level, selects the target, and scrolls it into view. If the target is in another workspace of the current project, it is located within that workspace's tree. An external directory without an owning workspace uses itself as the browsing root. Directory locating keeps opened files and drafts. When the panel is too narrow, directory locating resumes once the tree is visible again.

For a local link ending in `.html` whose type is not yet confirmed, the target type is determined first through the Device's `stat`. Locating uses the authorization of the current account, session, and file panel; later operations or context switches invalidate the old location.

The chat area under the title bar and the right-side single-content panel use a unified rounded background card with a light border and add no outer shadow. File resource pages are the exception: they no longer wrap a large rounded background outside and keep only the separate cards of the file tree and the file content. The chat card keeps an outer margin on the left, as does the right side after it is collapsed; when expanded, a compact transparent drag gap remains between the two. The entry icons and text of a new tab are centered within their own cards.

## State ownership

`workbenchPanels.ts` defines tab descriptions, resource page selection, singletons, ordering, close-neighbor selection, and persistence resolution; `useWorkbenchPanels` isolates state by authorized account, engine connection, product, and product session. `SideDock` is a controlled tab view and no longer keeps a second copy of the active item on its own.

Storage records the outer tabs' stable IDs, order, custom names, current selection, the session-level right-side width, and each FileViewer's independent location, inner opened-file order and current file, directory tree width, and collapse preference; it does not save file bodies. Explicitly opening a file uses an opaque intent ID that is unique per run, and restoring a layout does not replay old requests; an explicitly saved empty file list also means the user has closed the files, and old targets are not used to reopen them. When a canonical read fails, the old state is not overwritten as an "empty record"; the failure fence and the in-memory cache share the same lifetime, and saving resumes only after an explicit re-read succeeds.

The directory tree can be collapsed manually, and also collapses when a drag crosses its minimum width; when the resource page container is narrower than the sum of the minimum widths of two cards plus the divider, it is temporarily collapsed automatically and restored automatically once the width recovers. The temporary automatic state does not override the manual preference. When expanded, the only button sits to the right of the directory selector; when collapsed, it moves to the far left of the file tab bar, and the restore entry is kept even with zero files. Hiding the tree stops only tree refresh and does not disable the currently visible file content or file tabs; when too narrow, the expand entry is explicitly disabled so the two cards are not squeezed broken.

The browser records only UI layout metadata (the UI id for a logical tabId, custom names, and order) and records no URL or guest instance. An outer item is restored only after the main process re-confirms that the page exists; Storage cannot fabricate closed pages or stale pages from the last app run.

File instances isolate bodies, drafts, and save queues through `useInstanceFileTabs`; after session navigation unmounts them, unsaved bodies are kept in memory and reused when switching back to the original instance; they are released only once closing is confirmed. This in-memory draft does not promise recovery after the app quits.

Automatic refresh of the file directory and clean bodies belongs only to the currently visible file page. Switching tabs, collapsing the right side, hiding the window or page, or leaving the session stops polling and invalidates the old refresh eligibility; returning does one catch-up read of the current page and resumes polling, and no timer runs for each background instance on its own. A restored hidden file tab delays reading its body until first activation. The user's explicit saves and the necessary unsaved-exit protection are not dropped because a tab is hidden.

Creating a terminal resource page directly shows the full working-directory list of the current project, without appending a "New terminal" button or a separate device-selection step; when there is no project, the directory already bound to the current session is used. A directory implies its owning device; once selected, the existing terminal API is used with that directory's `device_id` and `cwd` passed explicitly, without falling back to the left-side current directory. Loading, source failure, and an empty list are each presented separately, and old directory buttons cannot switch to a new session, instance, or account.

The subagent tab stores the list or current-detail selection under the workbench's account/connection/product/session scope. A list row click, a tool-card jump, and returning to the list update the same selection record; the selected subagent is restored after switching sessions, component remounting, and refresh. Storage records only `childAgentId`/`toolCallId`; the state, title, name, and result in old records are not treated as restoration facts. The current catalog continuously confirms the definition and avatar by exact identity; the detail's title, running/completed/failed/stopped motion, the user-waiting marker, and the stop capability come from the subagent's own timeline `agent`/`pending` snapshots. Until its own snapshot arrives, or if reading fails, the running motion or stop capability of the old entry is not carried over; a late catalog does not switch to another agent with the same name or same task. Dispatch rows on the timeline show only the dispatch action, the subagent icon and name, and the task name. Clicking opens the subagent details, which show the subagent's current status.

The terminal persists only its own PTY location, and existence is re-confirmed by the server catalog on restore. On switching away, the terminal view is hidden and observation is paused; xterm is released after queued input has been processed. When switching back to the same terminal, xterm rebuilds the screen from the output retained by the device. The terminal component unifies the themed background across xterm's layers, and the pixels left over from whole rows are filled with the same themed background. Process status continues to come from the existing server-side projection.

The existence of browser pages is owned by the Electron main process. The logical `tabId` is kept separate from the physical guest and generation; the renderer projects the page list from main-process events and snapshots. `BrowserGuestSurfaceHost` holds the actual pages, and the workbench tab controls only where they are shown and where they can be interacted with. On switching away, the toolbar and page placeholder components are unmounted; switching back continues to show the original page held by the host. Closing a page, deleting a session, and switching accounts each go through their own explicit cleanup boundary. A new page keeps its own in-memory login partition; this round did not change it to a persistent login shared across pages, nor does it promise recovery of the web navigation history after the app quits.

## Browser tool

The MCP exposes only one `js({code,title,timeout_ms?})` tool; each use runs in an independent Worker, JavaScript variables and module caches are not kept across calls, and browser pages are held continuously by the main process.

```js
const { setupBrowserRuntime } = await import('anywhere:browser');
await setupBrowserRuntime({ globals: globalThis });
const browser = await agent.browsers.get('iab');
nodeRepl.write(await browser.documentation());
```

A multi-page operation first returns `browser.tabs.list()` for the model to inspect, and later uses `browser.tabs.get(id)` based on the current tab ID/URL/title facts. `agent.browsers.open(url)` reuses an existing controlled page by hostname; when an independent page is needed, one is created explicitly. Only an explicit new/get request from the product session currently in the foreground expands the right side and locates the tab; ordinary state pushes and background sessions do not steal focus. The conversation area no longer shows browser thumbnails, and automatic frame capture with no consumer is no longer started after a guest is ready.

Tool credentials are bound to the real account, product, engine connection, and product session; a script cannot specify an owner or switch these bindings. Each Worker command re-checks the current execution eligibility on the main thread, and a queued operation is checked again when actually dispatched; cross-session, closed-tab, stale-generation, and late operations after a cancellation MUST be rejected. Screenshots and credentials continue to reuse the main process's capture/surface lease and host-matching boundary.

The complete workflow lives in `backend/builtin-skills/browser-guide/SKILL.md`. The API and capability attachments are generated by `desktop/src/browser/script-api-manifest.json` and the runtime documentation renderer, and the build check verifies attachment consistency; the dynamic `browser.documentation()` provides the capabilities actually available. The MCP request time limit is explicitly configured as 150 seconds for the built-in browser, covering the script maximum of 120 seconds plus transport margin, and does not change the engine default for other MCPs.

The implementation aligns with the reference implementation's "single script tool + object API + manual" layering and keeps Anywhere's signed-session and resource-cleanup contracts. Extension backends, Computer Use, closed Shadow DOM, screen recording, and full native Playwright are outside the current support scope. See [Browser Script API](browser-script-api.md).

## Verification entry points

The default frontend tests automatically collect `workbenchPanels.test.ts`, `workbenchDock.test.ts`, `dynamicPanelComponents.test.ts`, and `terminalPanel.test.ts`; they verify state reduction and isolation, the actual tab shell and new-page interaction, file instances/closing/singleton locating, and PTY ownership and the create-close race respectively.

The default desktop tests cover tab ownership, the tool single-entry contract, and the main-process lifecycle; the existing isolated Electron browser entry verifies real multi-page navigation, screenshots, popups, closing, and account boundaries. See [Verification](../reference/verification.md) for the concrete commands and the local browser environment.
