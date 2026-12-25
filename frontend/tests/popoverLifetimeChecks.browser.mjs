// Called with an existing Vite-backed Playwright page; no navigation or server startup.
export async function popoverLifetimeChecks(page) {
  const checks = await page.evaluate(async () => {
    const popovers = await import('/src/utils/elementPopover.ts');
    const { showChipPopover, showAsyncChipPopover, scheduleHideElementPopover, hideElementPopover } = popovers;
    const host = document.createElement('div');
    host.dataset.popoverLifetimeFixture = '';
    host.style.cssText = 'position:fixed;left:24px;top:24px;z-index:1';
    document.body.append(host);
    const completed = [];
    const assert = (condition, message) => {
      if (!condition) throw new Error(`popover lifetime: ${message}`);
    };
    const pause = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
    const tooltip = () => document.querySelector('.element-descriptor-popover');
    const visible = () => {
      const el = tooltip();
      return !!el?.isConnected && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden';
    };
    const closed = async (reason) => {
      const deadline = performance.now() + 2000;
      while (visible() && performance.now() < deadline) await pause(10);
      assert(!visible(), reason);
    };
    const shown = (title) => {
      assert(visible(), `${title}: tooltip must be visible`);
      assert(tooltip().querySelector('.edp-title')?.textContent === title, `${title}: exact current title`);
      assert(document.querySelectorAll('.element-descriptor-popover').length === 1, `${title}: only one singleton DOM node`);
    };
    const anchor = (name) => {
      const el = document.createElement('span');
      el.dataset.referenceSource = `${name}:original`;
      const label = document.createElement('span');
      label.textContent = name;
      el.append(label);
      host.append(el);
      return el;
    };
    const deferred = () => {
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      return { promise, resolve };
    };
    const reopen = (el, title) => {
      showChipPopover(el, title, `body for ${title}`);
      shown(title);
    };

    try {
      hideElementPopover();
      const first = anchor('first');
      showChipPopover(first, 'ordinary', 'ordinary body', undefined, 'ordinary meta');
      shown('ordinary');
      assert(tooltip().querySelector('.edp-chip-body')?.textContent === 'ordinary body', 'ordinary detail body renders');
      assert(tooltip().querySelector('.edp-meta')?.textContent === 'ordinary meta', 'ordinary metadata renders');
      for (let i = 0; i < 5; i++) reopen(first, `repeat-${i}`);
      completed.push('normal display and repeated-show singleton');

      first.remove();
      await closed('removing the active anchor automatically dismisses its tooltip');
      const next = anchor('next');
      reopen(next, 'after-remove');
      completed.push('disconnected anchor dismissal and reopening');

      // No hide API: mutate the existing text node as a framework patch would.
      next.firstChild.firstChild.data = 'updated label';
      await closed('patching the active label text automatically dismisses its tooltip');
      reopen(next, 'after-text-change');
      next.dataset.referenceSource = 'next:replacement-source';
      await closed('changing the active source attribute automatically dismisses its tooltip');
      reopen(next, 'after-source-change');
      completed.push('label text and source mutation dismissal without explicit hide');

      const duringHide = deferred();
      showAsyncChipPopover(next, { title: 'pending mouseleave hide' }, () => duringHide.promise);
      shown('pending mouseleave hide');
      scheduleHideElementPopover();
      duringHide.resolve({ title: 'resolved during hide delay', body: 'must not cancel dismissal' });
      await closed('an async result during the mouseleave delay must not cancel the scheduled hide');
      reopen(next, 'after-resolve-during-hide');
      completed.push('async result during hide delay preserves scheduled dismissal');

      const delayed = deferred();
      const oldOwner = {};
      showAsyncChipPopover(next, { title: 'delayed initial' }, () => delayed.promise, oldOwner);
      shown('delayed initial');
      scheduleHideElementPopover();
      await closed('scheduled mouseleave hide dismisses the tooltip');
      delayed.resolve({ title: 'late after delay', body: 'must remain hidden' });
      await pause();
      assert(!visible(), 'an async result after delayed hide cannot reopen the tooltip');
      reopen(next, 'after-delayed-result');
      hideElementPopover(oldOwner);
      shown('after-delayed-result');
      completed.push('delayed dismissal rejects late async result and stale owner');

      const stale = deferred();
      showAsyncChipPopover(next, { title: 'old anchor initial' }, () => stale.promise, oldOwner);
      shown('old anchor initial');
      const other = anchor('other');
      const otherOwner = {};
      showChipPopover(other, 'other anchor', 'new content', otherOwner);
      shown('other anchor');
      next.firstChild.textContent = 'old anchor changed';
      next.remove();
      await pause();
      shown('other anchor');
      stale.resolve({ title: 'stale replacement', body: 'must not replace other anchor' });
      await pause();
      shown('other anchor');
      hideElementPopover(oldOwner);
      shown('other anchor');
      completed.push('new anchor is isolated from old mutations, owner and async result');

      // A response invalidated by a source mutation must also stay dismissed.
      const mutated = deferred();
      showAsyncChipPopover(other, { title: 'mutating source' }, () => mutated.promise);
      shown('mutating source');
      other.dataset.referenceSource = 'other:changed-during-load';
      await closed('source mutation dismisses a loading tooltip');
      mutated.resolve({ title: 'late after source mutation' });
      await pause();
      assert(!visible(), 'source-invalidated async result cannot reopen the tooltip');
      completed.push('source mutation invalidates pending async result');

      // A captured listener must see scrolls from nested scrolling containers too.
      for (const event of ['scroll', 'resize', 'Escape']) {
        reopen(other, `before-${event}`);
        if (event === 'scroll') host.dispatchEvent(new Event('scroll', { bubbles: false }));
        else if (event === 'resize') window.dispatchEvent(new Event('resize'));
        else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await closed(`${event} closes the active tooltip`);
        reopen(other, `after-${event}`);
      }
      completed.push('nested scroll, resize and Escape dismissal with reopening');

      scheduleHideElementPopover();
      hideElementPopover();
      await closed('explicit cleanup dismisses the tooltip');
      const finalAnchor = anchor('final');
      reopen(finalAnchor, 'after-cleanup');
      other.dataset.referenceSource = 'old observer must be detached';
      other.remove();
      await pause(220);
      shown('after-cleanup');
      completed.push('cleanup cancels old timer and observer; fresh anchor stays open');
      return completed;
    } finally {
      hideElementPopover();
      host.remove();
    }
  });
  console.log(`PASS popover lifetime: ${checks.join('; ')}`);
  return checks;
}
