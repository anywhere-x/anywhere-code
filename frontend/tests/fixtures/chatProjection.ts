/** Project individual fixture frames through the real data package and product layout. */
import type { LiveDocument, TimelineItem } from '@anywhere-x/engine-sdk';
import * as data from '@anywhere-x/conversation-data';
import { projectChat, type ChatViewPolicy } from '../../src/view/timelinePolicy';

export { applyLiveOp, emptyLiveDocument } from '@anywhere-x/engine-sdk/browser';
export { pageEntries, runEntries, sessionTimelineEntries, projectInboxItem, pendingUserNodes, findRewindCheckpoint } from '@anywhere-x/conversation-data';

export function projectEntries(entries: Iterable<TimelineItem>, policy: ChatViewPolicy) {
  return projectChat(data.projectEntries(entries), policy);
}

export function toItem(entry: TimelineItem, policy: ChatViewPolicy) {
  return projectEntries([entry], policy)[0] ?? null;
}

export function projectWithLive(entries: Iterable<TimelineItem>, live: LiveDocument, policy: ChatViewPolicy) {
  return projectChat(data.projectWithLive(entries, live), policy);
}
