const mix = (a: number, b: number, t: number) => a + (b - a) * t
function ease(t: number, a = 0, b = 1) {
  const s = Math.min(1, Math.max(0, (t - a) / (b - a)))
  return s * s * (3 - 2 * s)
}

const terminal = Math.atan2(17, 8)
const halfWidth = 1.625
function joinTip(at: number[], n1: number[], n2: number[], amount: number) {
  const span = Math.max(0.00001, 1 + n1[0] * n2[0] + n1[1] * n2[1])
  const pt = (n: number[]) => at.map((v, j) => v + halfWidth * n[j])
  const mid = n1.map((v, j) => (v + n2[j]) * mix(0.5, 1 / span, amount))
  const points = [at, pt(n1), pt(mid), pt(n2)]
  const polygon = (p: number[][]) => 'M' + p.map((pair) => pair.join(',')).join(' L') + ' Z'
  return polygon(points) + polygon(points.map(mirror))
}
const mirror = ([x, y]: number[]) => [-x, y]
function twin(half: number[][]) {
  const pts = half.slice(1).reverse().map(mirror).concat(half)
  return 'M' + pts.map((p) => p.map((n) => n.toFixed(3)).join(',')).join(' L')
}
export function drawMark(
  x: number,
  stroke: SVGPathElement,
  cross: SVGPathElement,
  tips: SVGPathElement,
) {
  const phase = Math.floor(x),
    t = Math.max(0, (x - phase - 0.38) / 0.62)
  let body: number[][] = [],
    cap: number[][] = [],
    joins = ''
  if (phase === 0) {
    // Swing both halves of the A crossbar around the moving feet.
    const s = ease(t, 0.06, 0.93),
      slide = ease(t, 0, 0.59),
      swing = ease(t, 0, 1)
    const x = mix(10, 8, s),
      y = mix(10, 8, s),
      foot = [x, y]
    const anchor = mix(0.685, 1, slide),
      pin = [x * anchor, mix(-9, y, anchor)]
    const a = mix(Math.PI, terminal, swing)
    const length = mix(6.85, Math.hypot(8, 17), ease(t, 0.25, 1))
    const end = [pin[0] + length * Math.cos(a), pin[1] - length * Math.sin(a)]
    body = [[0, -9], foot]
    cross.setAttribute('d', 'M' + pin + ' L' + end + ' M' + mirror(pin) + ' L' + mirror(end))
    const inner = Math.atan2(y + 9, x)
    if (t > 0.59)
      joins = joinTip(
        foot,
        [-Math.sin(inner), Math.cos(inner)],
        [Math.sin(a), Math.cos(a)],
        ease(t, 0.59, 1),
      )
  } else if (phase === 1) {
    // Flip a second W vertically to close both diamonds.
    const axis = mix(-9, 0, ease(t, 0, 0.55))
    const flip = Math.cos(Math.PI * Math.max(0, (t - 0.16) / 0.84))
    const reflected = axis + (8 - axis) * flip
    body = [
      [0, axis],
      [8, 8],
      [16, axis],
    ]
    cap = [
      [0, axis],
      [8, reflected],
      [16, axis],
    ]
    if (flip < 0) {
      const a = Math.atan2(8 - axis, 8),
        b = Math.atan2(axis - reflected, 8)
      joins = joinTip(
        [16, axis],
        [Math.sin(a), Math.cos(a)],
        [Math.sin(b), -Math.cos(b)],
        ease(-flip),
      )
    }
  } else {
    // Slide the outer corners inward to recover the A crossbar.
    tips.setAttribute('d', '')
    const s = ease(t, 0, 0.75),
      lift = ease(t, 0, 0.68),
      extend = ease(t, 0.65, 1)
    const peak = -9 * lift
    const tip = [mix(16, 6.85, s), 4.015 * s]
    const corner = [tip[0] / 2, mix(-8, (peak + tip[1]) / 2, lift)]
    const valley = [tip[0] / 2, mix(8, 4.015, s)]
    const path =
      twin([[0, peak], corner, tip]) +
      ' L' +
      [valley, [0, 4.015 * s], mirror(valley)].map((p) => p.join(',')).join(' L') +
      ' Z'
    stroke.setAttribute('d', path)
    const foot = [mix(tip[0], 10, extend), mix(tip[1], 10, extend)]
    cross.setAttribute('d', extend > 0 ? twin([[0, peak], corner, foot]) : '')
    return
  }
  stroke.setAttribute('d', twin(body))
  if (phase === 1) cross.setAttribute('d', twin(cap))
  tips.setAttribute('d', joins)
}
