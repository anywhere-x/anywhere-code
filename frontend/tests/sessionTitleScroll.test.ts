import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionTitleScroll } from '../src/components/sidebar/sessionTitleScroll'

function fixture() {
  const listeners = new Map<string, () => void>()
  const media = { matches: false, addEventListener: (_: string, fn: () => void) => listeners.set('motion', fn), removeEventListener: () => listeners.delete('motion') }
  const animations: any[] = []
  let resize: () => void = () => {}
  const doc = { hidden: false, addEventListener: (_: string, fn: () => void) => listeners.set('visibility', fn), removeEventListener: () => listeners.delete('visibility'), fonts: { addEventListener: (_: string, fn: () => void) => listeners.set('fonts', fn), removeEventListener: () => listeners.delete('fonts') }, defaultView: { matchMedia: () => media, ResizeObserver: class { constructor(fn: () => void) { resize = fn } observe() {} disconnect() { listeners.set('disconnected', () => {}) } } } }
  const viewport = { ownerDocument: doc, style: { clipPath: '', textOverflow: '' }, getBoundingClientRect: () => ({ left: 0, right: 200, width: 200 }) }
  const track = { getBoundingClientRect: () => ({ width: 300 }), animate: (frames: any, options: any) => { const animation = { frames, options, currentTime: 0, playState: 'running', cancelled: false, effect: { setKeyframes(value: any) { animation.frames = value }, updateTiming(value: any) { Object.assign(animation.options, value) } }, finish() { this.currentTime = this.options.delay + this.options.duration; this.playState = 'finished' }, pause() { this.playState = 'paused' }, play() { this.playState = 'running' }, cancel() { this.cancelled = true } }; animations.push(animation); return animation } }
  const actions = { getBoundingClientRect: () => ({ left: 160 }), ownerDocument: doc }
  const scroll = createSessionTitleScroll(viewport as any, track as any, actions as any)
  return { scroll, animations, listeners, doc, media, resize: () => resize(), track, viewport }
}

test('one linear pass uses the action backing plus 18px fade and waits 800ms', () => {
  const f = fixture()
  f.scroll.update(true, 'long')
  assert.equal(f.animations.length, 1)
  assert.deepEqual(f.animations[0].frames, [{ transform: 'translateX(0)' }, { transform: 'translateX(-158px)' }])
  assert.deepEqual(f.animations[0].options, { delay: 800, duration: 3950, easing: 'linear', fill: 'both', iterations: 1 })
  f.resize(); f.scroll.update(true, 'long')
  assert.equal(f.animations.length, 1, 'same geometry and polling never restart')
  f.scroll.update(true, 'renamed')
  assert.equal(f.animations[0].cancelled, true)
  assert.equal(f.animations.length, 2)
  f.scroll.update(false, 'renamed')
  assert.equal(f.animations[1].cancelled, true)
  assert.equal(f.viewport.style.clipPath, '')
  f.scroll.destroy()
})

test('visibility pauses/resumes without replay; motion preference and unmount release resources', () => {
  const f = fixture(); f.scroll.update(true, 'long')
  f.doc.hidden = true; f.listeners.get('visibility')!()
  assert.equal(f.animations[0].playState, 'paused')
  f.doc.hidden = false; f.listeners.get('visibility')!()
  assert.equal(f.animations[0].playState, 'running')
  assert.equal(f.animations.length, 1)
  f.media.matches = true; f.listeners.get('motion')!()
  assert.equal(f.animations[0].cancelled, true)
  f.media.matches = false; f.listeners.get('motion')!()
  assert.equal(f.animations.length, 2)
  f.scroll.destroy()
  assert.equal(f.animations[1].cancelled, true)
  assert.equal(f.listeners.has('visibility'), false)
  assert.equal(f.listeners.has('fonts'), false)
  assert.equal(f.listeners.has('motion'), false)
  assert.equal(f.listeners.has('disconnected'), true)
})

test('finished title stays at its visible endpoint across repeated hidden/visible transitions', () => {
  const f = fixture(); f.scroll.update(true, 'long')
  const animation = f.animations[0]
  const endTime = animation.options.delay + animation.options.duration
  // Model WAAPI's observable play-from-end behavior: play() at the end
  // rewinds currentTime, including when pause() first changed finished to paused.
  animation.currentTime = endTime
  animation.playState = 'finished'
  let pauseCalls = 0, playCalls = 0
  animation.pause = () => { pauseCalls++; animation.playState = 'paused' }
  animation.play = () => {
    playCalls++
    if (animation.currentTime >= endTime) animation.currentTime = 0
    animation.playState = 'running'
  }
  const visibleTransform = () => animation.currentTime >= endTime
    ? animation.frames[1].transform : animation.frames[0].transform
  try {
    assert.equal(visibleTransform(), 'translateX(-158px)')
    for (let cycle = 0; cycle < 2; cycle++) {
      f.doc.hidden = true; f.listeners.get('visibility')!()
      f.doc.hidden = false; f.listeners.get('visibility')!()
      assert.equal(animation.currentTime, endTime, 'returning to foreground must not rewind the completed pass')
      assert.equal(visibleTransform(), 'translateX(-158px)', 'last character remains at the visible endpoint')
      assert.equal(animation.playState, 'finished')
    }
    assert.equal(pauseCalls, 0)
    assert.equal(playCalls, 0)
    assert.equal(f.animations.length, 1)
  } finally { f.scroll.destroy() }
})

test('titles fitting the full viewport never animate even when they overlap the hidden action reserve', () => {
  const f = fixture()
  for (const width of [143, 180, 200]) {
    f.track.getBoundingClientRect = () => ({ width })
    f.scroll.update(true, `boundary ${width}`)
    assert.equal(f.animations.length, 0, `width ${width} fits the 200px viewport`)
    assert.equal(f.viewport.style.clipPath, '')
  }
  f.scroll.destroy()
})

test('geometry updates preserve remaining delay, travelled pixels, and finished endpoint without replay', () => {
  const f = fixture(); let width = 300
  f.track.getBoundingClientRect = () => ({ width })
  f.scroll.update(true, 'long')
  const animation = f.animations[0]
  animation.currentTime = 350
  width = 320; f.resize()
  assert.equal(f.animations.length, 1)
  assert.equal(animation.currentTime, 350, '450ms of initial delay remains')
  animation.currentTime = 1800
  width = 340; f.listeners.get('fonts')!()
  assert.equal(animation.currentTime, 1800, '40px already travelled; do not return to zero')
  assert.equal(animation.options.delay, 800)
  assert.equal(animation.options.duration, (340 - 142) / 40 * 1000)
  f.viewport.getBoundingClientRect = () => ({ left: 0, right: 190, width: 190 })
  f.resize()
  assert.equal(animation.currentTime, 1800, 'viewport resizing preserves progress too')
  assert.equal(f.animations.length, 1)
  animation.finish()
  width = 400; f.resize()
  assert.equal(animation.playState, 'finished')
  assert.equal(animation.currentTime, 800 + (400 - 142) / 40 * 1000)
  assert.equal(animation.frames[1].transform, 'translateX(-258px)')
  assert.equal(f.animations.length, 1, 'finished geometry changes update the endpoint rather than starting another pass')
  width = 180; f.resize()
  assert.equal(animation.cancelled, true, 'a fitting title is static')
  width = 400; f.resize()
  assert.equal(f.animations.at(-1).playState, 'finished', 'temporarily fitting does not grant a second pass')
  f.scroll.update(true, 'renamed')
  assert.equal(f.animations.at(-1).currentTime, 0, 'only title/selection changes reset progress')
  f.scroll.destroy()
})

test('short titles stay still; font/size changes remeasure only when distance changes', () => {
  const f = fixture(); let width = 100
  f.track.getBoundingClientRect = () => ({ width })
  f.scroll.update(true, 'short'); assert.equal(f.animations.length, 0)
  width = 250; f.listeners.get('fonts')!()
  assert.equal(f.animations.length, 1)
  f.listeners.get('fonts')!(); assert.equal(f.animations.length, 1)
  width = 350; f.resize(); assert.equal(f.animations.length, 1, 'geometry retargets the existing pass')
  f.scroll.destroy(); width = 400; f.resize()
  assert.equal(f.animations.length, 1, 'late observer callback cannot recreate animation')
})
