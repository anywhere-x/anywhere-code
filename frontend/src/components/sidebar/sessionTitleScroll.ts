// One pass per selection or hover. The action overlay always bounds the
// endpoint, and counts toward overflow while shown by mouse hover or row focus.
export function createSessionTitleScroll(viewport: HTMLElement, track: HTMLElement, actions: HTMLElement) {
  const doc = viewport.ownerDocument;
  const view = doc.defaultView;
  const motion = view?.matchMedia('(prefers-reduced-motion: reduce)');
  let animation: Animation | undefined;
  let active = false;
  let overlayVisible = false;
  let title = '';
  let signature = '';
  let elapsed = 0;
  let finished = false;
  let destroyed = false;

  function clear() {
    animation?.cancel();
    animation = undefined;
    viewport.style.clipPath = '';
    viewport.style.textOverflow = '';
  }
  function remember() {
    if (!animation) return;
    elapsed = Number(animation.currentTime ?? 0);
    finished ||= animation.playState === 'finished';
  }
  function visibility() {
    // Never pause/play a finished animation: play-from-end rewinds it.
    if (!animation || animation.playState === 'finished') return;
    if (doc.hidden) animation.pause();
    else if (animation.playState === 'paused') animation.play();
  }
  function measure() {
    if (destroyed) return;
    const box = viewport.getBoundingClientRect();
    const available = Math.max(0, Math.min(box.right, actions.getBoundingClientRect().left - 18) - box.left);
    const width = track.getBoundingClientRect().width;
    const fitsNormally = width <= box.width;
    const obscuredByActions = overlayVisible && width > available;
    const shouldScroll = active && (!fitsNormally || obscuredByActions);
    const next = JSON.stringify([shouldScroll, title, width, box.width, available, Boolean(motion?.matches)]);
    if (signature === next) return;
    signature = next;
    remember();
    if (!shouldScroll || motion?.matches || available <= 0 || !track.animate) {
      clear();
      return;
    }
    const distance = width - available;
    const frames = [{ transform: 'translateX(0)' }, { transform: `translateX(-${distance}px)` }];
    const timing = { delay: 800, duration: distance / 40 * 1000, easing: 'linear', fill: 'both' as FillMode, iterations: 1 };
    viewport.style.clipPath = `inset(0 ${Math.max(0, box.width - available)}px 0 0)`;
    viewport.style.textOverflow = 'clip';
    if (animation) {
      const effect = animation.effect as KeyframeEffect;
      effect.setKeyframes(frames);
      effect.updateTiming(timing);
    } else {
      animation = track.animate(frames, timing);
    }
    // The unchanged 800ms delay and absolute elapsed time preserve both the
    // remaining initial wait and pixels travelled at 40px/s across remeasurement.
    if (finished || elapsed >= timing.delay + timing.duration) {
      finished = true;
      animation.finish();
    } else {
      animation.currentTime = elapsed;
      if (doc.hidden) visibility();
    }
  }
  const observer = view?.ResizeObserver ? new view.ResizeObserver(measure) : undefined;
  observer?.observe(viewport);
  observer?.observe(track);
  observer?.observe(actions);
  motion?.addEventListener('change', measure);
  doc.addEventListener('visibilitychange', visibility);
  doc.fonts?.addEventListener('loadingdone', measure);

  return {
    update(enabled: boolean, fullTitle: string, actionsShown = false) {
      // A title that fits without the overlay gets a fresh pass when it returns.
      const overlayCleared = overlayVisible && !actionsShown
        && track.getBoundingClientRect().width <= viewport.getBoundingClientRect().width;
      if (active !== enabled || title !== fullTitle || overlayCleared) {
        clear();
        elapsed = 0;
        finished = false;
        signature = '';
      }
      active = enabled;
      overlayVisible = actionsShown;
      title = fullTitle;
      measure();
    },
    destroy() {
      destroyed = true;
      clear();
      observer?.disconnect();
      motion?.removeEventListener('change', measure);
      doc.removeEventListener('visibilitychange', visibility);
      doc.fonts?.removeEventListener('loadingdone', measure);
    },
  };
}
