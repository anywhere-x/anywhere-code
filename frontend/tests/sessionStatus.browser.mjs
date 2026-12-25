// Actual sidebar + status composable + SDK/SSE; the server owns every fixture fact.
import { checkSidebarSessionActions, openUngroupedSessions } from './sidebarSessionActionsChecks.browser.mjs';
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { closeFixturePage } from './fixtures/browserPage.mjs';
import { installSessionStatusDesktop } from './fixtures/sessionStatusDesktop.mjs';
import { installObservationFixture, observationOpening } from './fixtures/sessionObservation.mjs';
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL;
assert.ok(origin, "CHAT_TEST_URL must identify this run’s isolated Vite");
const evidence = process.env.SIDEBAR_STATUS_EVIDENCE;
if (evidence) await mkdir(evidence, { recursive: true });
const connection = createEngineConnectionFixture("status-fixture");
const remote = { ...connection, name: "Remote B", connection_id: "status-remote", kind: "manual_remote", endpoint: "https://status.fixture.invalid" };
const statusPath = "/api/sessions/status";
const stalePoll = "stale";
const completionReadPhase = 10, remoteRunningPhase = 20, failedPhase = 21, stoppedPhase = 22, unreadRunningPhase = 23, offlinePhase = 99;
const machineTitle = "机器会话", userTitle = "用户会话", legacyTitle = "未绑定会话", missingTitle = "连接记录已丢失的会话";
const browser = await chromium.launch({ headless: true });
let phase = 0;
let page;
const requests = [], errors = [];
const { promise: initialStatusGate, resolve: releaseInitialStatus } = Promise.withResolvers();
const question = (block_id, agent_id = "child") => ({ agent_id, block_id, kind: "question" });
const approval = (agent_id, phase) => ({ agent_id, block_id: `approval-${phase}`, kind: "approval" });
function snapshot(id, pollPhase) {
  if (id === "missing") return { id, session_id: id, result: "unavailable" };
  const machine = id === "machine";
  const phase = pollPhase === stalePoll ? 1 : pollPhase;
  const revision = machine ? (pollPhase === stalePoll ? 2 : phase >= remoteRunningPhase ? 3 : 1) : phase + 1;
  const running = machine ? pollPhase !== stalePoll
    : (phase > 0 && phase < 4) || phase === remoteRunningPhase || phase === unreadRunningPhase;
  const outcome = running || phase < 4 ? null : phase === failedPhase ? "failed" : phase === stoppedPhase ? "interrupted" : "completed";
  const lastCompleted = machine || phase < 4 ? null : phase === unreadRunningPhase
    ? { run_id: "later-success", outcome: "completed", ended_at: 2200 }
    : { run_id: "finished", outcome: "completed", ended_at: 100 };
  const attention = machine ? [] : phase === 1 || phase === 2 ? [question(`question-${phase}`)]
    : phase === 5 ? [approval("child", phase)]
    : phase === 6 ? [question("main-question", "m")]
    : phase === 7 ? [approval("m", phase), question("child-question")]
    : phase === 8 ? [question("main-question-2", "m"), question("child-question-2")]
    : phase === 9 ? [approval("child", phase), question("child-question-3")] : [];
  const pendingBlockCount = attention.length || (!machine && phase === 3 ? 1 : 0);
  // The observed completion cursor can advance on another client without changing the outcome.
  const completionRead = !machine && phase >= completionReadPhase;
  return {
    id, session_id: id, main_agent_id: "m", result: "ok", lifecycle: "active", activity: running ? "running" : "idle",
    pending_block_count: pendingBlockCount,
    last_read_completed_run_id: completionRead ? "finished" : null, last_read_completed_rev: completionRead ? 5 : 0,
    summary: { rev: revision, agent_rev: revision, working: running, last_outcome: outcome,
      last_completed: lastCompleted, attention, last_activity_at: null },
  };
}

function catalogRecord(id, title, engine) {
  return { id, title, owner_user_id: connection.owner_user_id, binding_state: engine ? "bound" : "legacy_unresolved",
    connection_id: engine?.connection_id ?? null, product_id: engine?.product_id ?? null, engine_session_id: engine ? "same-engine-session" : null,
    agent_id: "m", group_name: null, project_path: null, pinned: 0, archived: 0, created_at: "2026-11-13T10:00:00Z", updated_at: "2026-11-13T10:00:00Z" };
}

async function pollAt(nextPhase) {
  phase = nextPhase;
  const [response] = await Promise.all([
    page.waitForResponse(async candidate => {
      if (new URL(candidate.url()).pathname !== statusPath) return false;
      if (nextPhase === offlinePhase) return candidate.status() === 503;
      if (candidate.status() !== 200) return false;
      const expectedRevision = nextPhase === stalePoll ? 2 : nextPhase + 1;
      return (await candidate.json()).items.some(item => item.id === 'user' && item.summary?.rev === expectedRevision);
    }),
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
  ]);
  assert.deepEqual(response.request().postDataJSON().session_ids.toSorted(), ["machine", "missing", "user"],
    "polls address bound product sessions, including an unavailable binding, and exclude unbound history");
}

const sweepSelector = "path.engine-icon-trace";

function inspectIcon(icon) {
  return icon.evaluate((svg, sweepSelector) => {
    const mark = svg.closest(".session-engine-mark");
    const slot = mark.getBoundingClientRect();
    const title = svg.closest(".session-item").querySelector(".session-title").getBoundingClientRect();
    const glyphs = [...svg.querySelectorAll("path.engine-icon-outline, path.engine-icon-detail")];
    const ring = svg.querySelector("circle.engine-icon-ring");
    const trace = svg.querySelector(sweepSelector);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    // Normalize computed colors and theme tokens, including CSS color-mix() results.
    const rgba = color => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = "transparent";
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    };
    const svgStyle = getComputedStyle(svg);
    const primary = svgStyle.getPropertyValue("--color-primary").trim();
    const textPrimary = svgStyle.getPropertyValue("--color-text-primary").trim();
    const iconOpacity = Number(getComputedStyle(mark).opacity) * Number(svgStyle.opacity);
    const measure = shape => {
      const bounds = shape.getBoundingClientRect();
      const matrix = shape.getScreenCTM();
      const style = getComputedStyle(shape);
      // SVG layout rectangles omit stroke. Convert it to screen CSS pixels via the CTM.
      const scale = style.vectorEffect === "non-scaling-stroke" ? 1
        : Math.max(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
      const stroke = parseFloat(style.strokeWidth) * scale;
      const box = { x: bounds.x - slot.x, y: bounds.y - slot.y, width: bounds.width, height: bounds.height };
      return { box, stroke, fill: style.fill, dash: style.strokeDasharray,
        opacity: iconOpacity * Number(style.opacity) * Number(style.strokeOpacity) };
    };
    const measureInk = shape => ({ ...measure(shape), color: rgba(getComputedStyle(shape).stroke) });
    const glyph = glyphs.map(measureInk);
    if (!ring || getComputedStyle(ring).display === "none") throw new Error("Missing visible session ring");
    const backdrop = measureInk(ring);
    const centerX = slot.x + backdrop.box.x + backdrop.box.width / 2;
    const centerY = slot.y + backdrop.box.y + backdrop.box.height / 2;
    // Sample the painted paths rather than using the empty corners of their layout boxes.
    const radii = path => {
      const matrix = path.getScreenCTM(), length = path.getTotalLength();
      return Array.from({ length: 97 }, (_, step) => {
        const point = path.getPointAtLength(length * step / 96).matrixTransform(matrix);
        return Math.hypot(point.x - centerX, point.y - centerY);
      });
    };
    const glyphReach = Math.max(...glyphs.map((path, index) => Math.max(...radii(path)) + glyph[index].stroke / 2));
    const inspectTrace = () => {
      if (!trace) return null;
      const style = getComputedStyle(trace);
      const presentation = { display: style.display, animationName: style.animationName };
      // The reduced-motion arc has no rendered bounds or usable CTM.
      if (style.display === "none") return presentation;
      const paint = measure(trace), arcRadii = radii(trace);
      const gradientId = style.stroke.match(/^url\(["']?[^#]*#([^"')]+)["']?\)$/)?.[1];
      const gradient = gradientId ? document.getElementById(gradientId) : null;
      const stops = Array.from(gradient?.querySelectorAll("stop") ?? [], stop => {
        const style = getComputedStyle(stop);
        return { offset: stop.offset.baseVal, opacity: Number(style.stopOpacity), color: rgba(style.stopColor) };
      });
      return { ...presentation, ...paint, transform: style.transform,
        angleFraction: trace.getTotalLength() / ring.getTotalLength(),
        minRadius: Math.min(...arcRadii), maxRadius: Math.max(...arcRadii),
        glyphGap: Math.min(...arcRadii) - paint.stroke / 2 - glyphReach,
        gradient: { id: gradientId, local: gradient instanceof SVGLinearGradientElement && gradient.ownerSVGElement === svg,
          unique: Boolean(gradientId && document.querySelectorAll(`#${CSS.escape(gradientId)}`).length === 1),
          units: gradient?.getAttribute("gradientUnits"), stops } };
    };
    const animations = mark.getAnimations({ subtree: true }).map(animation => {
      const frames = animation.effect.getKeyframes();
      const properties = [...new Set(frames.flatMap(frame => Object.keys(frame)))]
        .filter(key => !["offset", "computedOffset", "easing", "composite"].includes(key));
      return { onTrace: animation.effect.target === trace, css: animation instanceof CSSAnimation,
        playState: animation.playState, properties };
    });
    const allowedShapes = new Set([...glyphs, ring, trace]);
    const otherShapes = [...svg.querySelectorAll("path, circle, rect, ellipse, line, polyline, polygon, use, text")]
      .filter(shape => !allowedShapes.has(shape) && !shape.closest("defs"));
    return { glyph, ring: { ...backdrop, glyphGap: backdrop.box.width / 2 - backdrop.stroke / 2 - glyphReach },
      trace: inspectTrace(), animations, width: slot.width, height: slot.height, titleGap: title.x - slot.right,
      otherShapes: otherShapes.length, hasBadgeClass: Boolean(svg.querySelector(".engine-icon-indicator")),
      primary: rgba(primary), textPrimary: rgba(textPrimary), unreadSweep: rgba(`color-mix(in srgb, ${primary} 25%, ${textPrimary})`) };
  }, sweepSelector);
}

function assertSameBox(actual, expected, message) {
  for (const dimension of ["x", "y", "width", "height"]) {
    assert.ok(Math.abs(actual[dimension] - expected[dimension]) < 0.02, `${message} (${dimension})`);
  }
}

async function assertRenderedSweep(icon, frame, label) {
  const trace = icon.locator(sweepSelector);
  const elapsed = await trace.evaluate(path => {
    const animation = path.getAnimations()[0];
    const elapsed = animation.currentTime;
    animation.pause();
    return elapsed;
  });
  try {
    const { clip, samples, orbit } = await trace.evaluate(async (path, frame) => {
      const animation = path.getAnimations()[0];
      await animation.ready;
      const { duration, delay } = animation.effect.getTiming();
      const svg = path.ownerSVGElement;
      const bounds = svg.getBoundingClientRect();
      const x = Math.floor(bounds.left), y = Math.floor(bounds.top);
      const clip = { x, y, width: Math.ceil(bounds.right) - x, height: Math.ceil(bounds.bottom) - y };
      const ring = svg.querySelector("circle.engine-icon-ring").getBoundingClientRect();
      const centerX = ring.x + ring.width / 2, centerY = ring.y + ring.height / 2;
      const radius = ring.width / 2;
      const length = path.getTotalLength();
      const pointsAt = (progress, points) => {
        animation.currentTime = delay + duration * progress;
        const matrix = path.getScreenCTM();
        return points.map(fraction => path.getPointAtLength(length * fraction).matrixTransform(matrix));
      };
      const orbit = [0, 0.25, 0.5, 0.75].map(progress => {
        const points = pointsAt(progress, [0, 0.25, 0.5, 0.75, 1]);
        return points.map(point => [(point.x - centerX) / radius, (point.y - centerY) / radius]);
      });
      const samples = pointsAt(frame, [0.1, 0.5, 0.9]).map(point => [point.x - x, point.y - y]);
      return { clip, samples, orbit };
    }, frame);
    const heads = orbit.map(points => points.at(-1));
    const clockwise = [[1, -1], [1, 1], [-1, 1], [-1, -1]];
    assert.ok(heads.every(([x, y], index) => Math.sign(x) === clockwise[index][0] && Math.sign(y) === clockwise[index][1]),
      `${label}: the arc head visits all four quadrants clockwise (${JSON.stringify(heads)})`);
    assert.ok(orbit.flat().every(([x, y]) => Math.abs(Math.hypot(x, y) - 1) < 0.012),
      `${label}: all sampled frames stay on the ring radius (${JSON.stringify(orbit)})`);
    const center = heads.reduce(([sumX, sumY], [x, y]) => [sumX + x / heads.length, sumY + y / heads.length], [0, 0]);
    assert.ok(Math.hypot(...center) < 0.012, `${label}: the animation pivots at the ring center (${center.join(", ")})`);
    const [tailAtZero, , midpointAtZero, , headAtZero] = orbit[0];
    assert.ok(tailAtZero[0] < 0 && headAtZero[0] > 0 && midpointAtZero[1] < -0.98,
      `${label}: the initial arc crosses the top from left to right`);

    const options = { clip, scale: "device", animations: "allow" };
    const painted = await page.screenshot(options);
    const backdrop = await page.screenshot({ ...options, style: `${sweepSelector} { visibility: hidden !important; }` });
    const strengths = await page.evaluate(async ({ painted, backdrop, samples, clip }) => {
      const decode = async data => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        return context;
      };
      const [withArc, withoutArc] = await Promise.all([decode(painted), decode(backdrop)]);
      const scaleX = withArc.canvas.width / clip.width, scaleY = withArc.canvas.height / clip.height;
      // Compare matched screenshots in a small pixel neighborhood around each arc centerline point.
      return samples.map(([x, y]) => {
        const px = Math.floor(x * scaleX), py = Math.floor(y * scaleY);
        const foreground = withArc.getImageData(px - 1, py - 1, 3, 3).data;
        const baseline = withoutArc.getImageData(px - 1, py - 1, 3, 3).data;
        return Math.max(...foreground.map((channel, index) => index % 4 === 3 ? 0 : Math.abs(channel - baseline[index])));
      });
    }, { painted: painted.toString("base64"), backdrop: backdrop.toString("base64"), samples, clip });
    const [tail, middle, head] = strengths;
    assert.ok(middle - tail > 8 && head - middle > 8, `${label}: gradient strengthens from tail to head in the actual render (${strengths.join(", ")})`);
  } finally {
    await trace.evaluate((path, elapsed) => {
      const animation = path.getAnimations()[0];
      animation.currentTime = elapsed;
      animation.play();
    }, elapsed);
  }
}

try {
  await checkSidebarSessionActions(browser, origin);
  // Sample a thin SVG stroke at device resolution while leaving CSS layout in CSS pixels.
  page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1100, height: 800 }, deviceScaleFactor: 4, reducedMotion: "no-preference" });
  page.setDefaultTimeout(15000);
  page.on("pageerror", error => errors.push(error.message));
  const catalog = [
    catalogRecord("machine", machineTitle, connection),
    catalogRecord("user", userTitle, remote),
    catalogRecord("legacy", legacyTitle),
    { ...catalogRecord("missing", missingTitle, remote), connection_id: "status-missing-engine" },
  ];
  await page.route("**/status-fixture", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }));
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    requests.push({ path, method: request.method(), body: request.method() === "POST" ? request.postDataJSON() : null });
    if (path === "/api/engine-connections") return json({ connections: [connection, remote] });
    if (isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, catalog);
    if (path === statusPath) {
      assert.equal(request.method(), "POST");
      const ids = request.postDataJSON().session_ids;
      assert.ok(Array.isArray(ids));
      const pollPhase = phase;
      if (pollPhase === 0) await initialStatusGate;
      return pollPhase === offlinePhase
        ? json({ error: "offline", code: "ENGINE_UNAVAILABLE", retryable: true }, 503)
        : json({ items: ids.map(id => snapshot(id, pollPhase)), server_time: new Date().toISOString() });
    }
    return json({ items: [] });
  });
  await page.addInitScript(installSessionStatusDesktop);
  const liveOpening = observationOpening("user", "m", {
    runId: "live-run",
    agent: { rev: 17, suspended: true, last_title: "live",
      last_completed: { run_id: "finished", outcome: "completed", ended_at: 100 } },
  });
  liveOpening.snapshot.status_summary = {
    rev: 17, agent_rev: 17, working: true, last_outcome: "completed",
    last_completed: liveOpening.snapshot.agents[0].last_completed, last_activity_at: null, attention: [],
  };
  await installObservationFixture(page, [liveOpening]);
  await page.goto(`${origin}/status-fixture`);
  await page.evaluate(async () => {
    const elementStyles = document.createElement("link");
    elementStyles.rel = "stylesheet";
    const stylesReady = new Promise((resolve, reject) => {
      elementStyles.onload = resolve;
      elementStyles.onerror = () => reject(new Error("Element Plus fixture stylesheet failed to load"));
    });
    elementStyles.href = "/node_modules/element-plus/dist/index.css";
    document.head.append(elementStyles);
    await stylesReady;
    const { createApp, h, onMounted, ref } = await import("/node_modules/.vite/deps/vue.js");
    const source = await (await fetch('/src/stores/app.ts')).text();
    const piniaUrl = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(match => match[1]).find(url => url.includes('pinia.js'));
    const { createPinia } = await import(piniaUrl);
    const { createRouter, createMemoryHistory } = await import("/node_modules/.vite/deps/vue-router.js");
    const { default: ElementPlus } = await import("/node_modules/.vite/deps/element-plus.js");
    const { i18n } = await import("/src/i18n/index.ts");
    const { loadEngineContextFixture } = await import("/tests/fixtures/engineContext.ts");
    const { useAppStore } = await import("/src/stores/app.ts");
    const { useSessionStatus } = await import("/src/composables/useSessionStatus.ts");
    const { default: Sidebar } = await import("/src/components/sidebar/Sidebar.vue");
    await import("/src/styles/common.css");
    await import("/src/styles/theme/light.css");
    await import("/src/styles/theme/dark.css");
    const directory = await loadEngineContextFixture("status-fixture");
    if (directory.items.value.length !== 2) throw new Error(`Status fixture engine directory did not load: ${JSON.stringify(directory.error.value)}`);
    const active = ref(null);
    const app = createApp({ setup() {
      const store = useAppStore();
      window.__setStatusActive = id => { active.value = id; store.currentSessionId = id; };
      window.__setStatusTheme = theme => store.setTheme(theme);
      window.__getStatusSelection = () => ({
        sessionId: store.currentSessionId,
        engineId: directory.selected.value?.connection_id ?? null,
        url: window.location.href,
      });
      useSessionStatus(() => active.value);
      onMounted(() => store.loadSessions());
      return () => h(Sidebar);
    } });
    const pinia = createPinia(); app.use(pinia).use(i18n).use(ElementPlus).use(createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: { render: () => null } }] }));
    app.mount("#root"); window.__statusApp = app;
  });
  const row = title => page.locator(".session-item").filter({ has: page.locator(".session-title", { hasText: title }) });
  const select = title => row(title).locator(".session-select");
  const mark = title => row(title).locator(".session-engine-mark");
  const icon = title => row(title).locator("svg.engine-run-icon");
  const iconState = (title, state) => icon(title).and(page.locator(`[data-run-state="${state}"]`));
  const descriptionIds = new Map();
  const description = async (title, ...expected) => {
    const { id, hidden, text } = await select(title).evaluate(button => {
      const id = button.getAttribute("aria-describedby");
      const label = id && document.getElementById(id);
      return { id, hidden: label?.hidden ?? false, text: label?.textContent.trim() ?? "" };
    });
    assert.ok(id && hidden, `${title}: the button references hidden description text`);
    if (descriptionIds.has(title)) assert.equal(id, descriptionIds.get(title), `${title}: its description ID remains stable`);
    else descriptionIds.set(title, id);
    assert.deepEqual(text.split(/\s*·\s*/), expected, `${title}: the description contains only bound engine information`);
  };
  const tooltip = page.getByRole("tooltip");
  const checkTooltip = async (...lines) => {
    for (const line of lines) await tooltip.getByText(line, { exact: true }).waitFor();
    const text = await tooltip.innerText();
    assert.equal(text.replace(/\s+/g, " ").trim(), lines.join(" "), "the tooltip contains only the expected text");
    return text;
  };
  const hoverEngine = async (title, ...lines) => {
    await mark(title).hover();
    return checkTooltip(...lines);
  };
  const dismissHover = async () => {
    await page.mouse.move(page.viewportSize().width - 1, 1);
    await tooltip.waitFor({ state: "hidden" });
  };
  const getSelection = () => page.evaluate(() => window.__getStatusSelection());
  const setTheme = theme => page.evaluate(theme => window.__setStatusTheme(theme), theme);
  const captureSidebar = async (state, theme) => {
    if (evidence) await page.locator(".sidebar").screenshot({ path: join(evidence, `${state}-${theme}.png`), animations: "allow" });
  };
  const glyphGeometry = new Map();
  let redGlyph, baselineRing;
  const checkIcon = async (title, state, { reducedMotion = false, unread = false } = {}) => {
    const locator = iconState(title, state).and(page.locator(unread ? ".is-unread" : ":not(.is-unread)"));
    await locator.waitFor();
    const view = await inspectIcon(locator);
    const { glyph, ring, trace, width, height, titleGap } = view;
    const name = `${title} (${state})`;
    assert.equal(view.otherShapes, 0, `${name}: only the engine glyph and the outside ring are drawn`);
    assert.equal(view.hasBadgeClass, false, `${name}: no old corner badge`);
    assert.ok(Math.abs(width - 18) < 0.02 && Math.abs(height - 18) < 0.02 && titleGap >= 0,
      `${name}: the 18px icon slot does not overlap the title`);
    assert.ok(glyph.length && glyph.every(part => part.stroke > 0 && part.opacity === 1 && part.color[3] === 255
      && part.fill === "none" && part.dash === "none"), `${name}: fixed, opaque glyph strokes`);
    const inkSize = axis => {
      const dimension = axis === "x" ? "width" : "height";
      return Math.max(...glyph.map(part => part.box[axis] + part.box[dimension] + part.stroke / 2))
        - Math.min(...glyph.map(part => part.box[axis] - part.stroke / 2));
    };
    assert.ok(inkSize("x") > 0 && inkSize("x") <= 12 && inkSize("y") > 0 && inkSize("y") <= 12,
      `${name}: the visible inner glyph, including stroke, fits within 12 CSS px`);
    const geometry = glyph.map(({ box, stroke }) => ({ box, stroke }));
    const previous = glyphGeometry.get(title);
    if (previous) {
      assert.equal(geometry.length, previous.length);
      geometry.forEach(({ box, stroke }, index) => {
        assertSameBox(box, previous[index].box, `${name}: stable glyph geometry`);
        assert.equal(stroke, previous[index].stroke);
      });
    } else glyphGeometry.set(title, geometry);
    if (redGlyph && title === userTitle) assert.deepEqual(glyph[0].color, redGlyph, `${name}: the cloud retains its configured red`);

    assert.equal(ring.dash, "none", `${name}: the backdrop is a full circle in every state`);
    assert.deepEqual(ring.color, unread ? view.primary : view.textPrimary, `${name}: the backdrop uses the actual theme token`);
    assert.notDeepEqual(ring.color, glyph[0].color, `${name}: the backdrop and glyph have distinct ink`);
    if (reducedMotion && !unread) {
      assert.ok(ring.opacity > 0.15 && ring.opacity < 0.5, `${name}: reduced motion slightly strengthens the continuous ring`);
    } else {
      assert.equal(ring.opacity, unread ? 1 : 0.15, `${name}: the backdrop opacity follows unread state`);
    }
    assert.ok(ring.fill === "none" && ring.color[3] > 0 && ring.stroke > 0 && ring.stroke <= 1, `${name}: the backdrop is a thin unfilled stroke`);
    baselineRing ??= ring;
    assertSameBox(ring.box, baselineRing.box, `${name}: every state reserves the same circle`);
    assert.equal(ring.stroke, baselineRing.stroke, `${name}: unread and read have equal stroke widths`);
    for (const paint of [ring, trace].filter(paint => paint && paint.display !== "none")) {
      const { x, y, width: ringWidth, height: ringHeight } = ring.box;
      const halfStroke = paint.stroke / 2;
      assert.ok(x >= halfStroke && y >= halfStroke && x + ringWidth + halfStroke <= width
        && y + ringHeight + halfStroke <= height, `${name}: the track and its highlight fit the slot`);
      assert.ok(paint.glyphGap >= 2, `${name}: at least 2 CSS px between the inner glyph and outer stroke, got ${paint.glyphGap}`);
    }
    if (state !== "running") assert.equal(trace, null, `${name}: the highlight is only present during a run`);
    if (reducedMotion) {
      assert.equal(trace?.display, "none", `${name}: reduced motion hides the arc`);
      assert.equal(trace.animationName, "none", `${name}: reduced motion disables the sweep's animation`);
    }
    if (state !== "running" || reducedMotion) assert.deepEqual(view.animations, [], `${name}: the entire icon stays still`);
    return view;
  };

  await openUngroupedSessions(page);
  await setTheme("light");
  // The first real HTTP status reply is still held while the bound rows report unknown.
  for (const [title, kind] of [[machineTitle, "builtin_local"], [userTitle, "manual_remote"], [legacyTitle, "unknown"], [missingTitle, "unknown"]]) {
    await iconState(title, "unknown").waitFor();
    assert.equal(await icon(title).count(), 1, `${title}: one engine / status icon`);
    assert.equal(await icon(title).getAttribute("data-engine-kind"), kind);
    assert.equal(await mark(title).getAttribute("title"), null, `${title}: the icon has no native tooltip`);
    assert.equal(await row(title).locator(".session-status-dot, .session-engine-label").count(), 0);
    await checkIcon(title, "unknown");
  }
  assert.notDeepEqual(glyphGeometry.get(machineTitle), glyphGeometry.get(userTitle), "the local computer and remote cloud remain distinct");
  const localHint = "在当前电脑上运行", remoteHint = "远程引擎", unknownEngine = "引擎未知";
  const legacyHint = "历史会话尚未归属引擎", missingHint = "暂无法读取此会话的引擎信息";
  await description(machineTitle, connection.name, localHint);
  await description(userTitle, remote.name, remoteHint, remote.endpoint);
  await description(legacyTitle, unknownEngine, legacyHint);
  await description(missingTitle, unknownEngine, missingHint);

  // While the initial poll is in flight, opening tooltips should use already loaded metadata.
  const selectionBeforeTooltip = await getSelection();
  const requestCountBeforeTooltip = requests.length;
  assert.equal(await tooltip.count(), 0);
  await hoverEngine(machineTitle, connection.name, localHint);
  await description(machineTitle, connection.name, localHint);
  await dismissHover();

  const otherControl = page.getByTestId("btn-new-session");
  await otherControl.focus();
  await otherControl.evaluate(button => {
    button.addEventListener("keydown", event => {
      if (event.key === "Escape") button.dataset.escapeReceived = String(!event.defaultPrevented);
    }, { once: true });
  });
  await hoverEngine(userTitle, remote.name, remoteHint, remote.endpoint);
  assert.equal(await tooltip.getByRole("link").count(), 0, "the remote endpoint is plain text");
  assert.equal(await otherControl.evaluate(button => button === document.activeElement), true, "pointer hover preserves focus");
  await page.keyboard.press("Escape");
  await tooltip.waitFor({ state: "hidden" });
  assert.equal(await otherControl.getAttribute("data-escape-received"), "true", "Escape reaches the independently focused control");
  await otherControl.blur();
  await dismissHover();

  for (const [title, hint] of [[legacyTitle, legacyHint], [missingTitle, missingHint]]) {
    await hoverEngine(title, unknownEngine, hint);
    await dismissHover();
  }

  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: viewport.height });
  await page.getByRole("button", { name: "收起 · 未分组", exact: true }).focus();
  // The group exposes its existing More action when keyboard focus moves into it.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await select(userTitle).evaluate(button => button === document.activeElement), true);
  await checkTooltip(userTitle, remote.name, remoteHint, remote.endpoint);
  const tooltipBox = await tooltip.boundingBox(), iconBox = await mark(userTitle).boundingBox();
  assert.ok(tooltipBox.x >= 0 && tooltipBox.y >= 0 && tooltipBox.x + tooltipBox.width <= 320
    && tooltipBox.y + tooltipBox.height <= viewport.height, "the keyboard tooltip fits in the narrow viewport");
  assert.ok(tooltipBox.x >= iconBox.x + iconBox.width - 1 || tooltipBox.y >= iconBox.y + iconBox.height - 1,
    "the tooltip opens beside or below its trigger without covering it");
  assert.equal(await tooltip.getByText(remote.endpoint, { exact: true }).evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = [...range.getClientRects()];
    const panel = element.closest('[role="tooltip"]').getBoundingClientRect();
    return text.length > 0 && text.every(box => box.left >= panel.left && box.right <= panel.right
      && box.top >= panel.top && box.bottom <= panel.bottom);
  }), true, "the complete endpoint stays readable in the narrow tooltip");
  await description(userTitle, remote.name, remoteHint, remote.endpoint);
  await page.keyboard.press("Escape");
  await tooltip.waitFor({ state: "hidden" });
  assert.equal(await select(userTitle).evaluate(button => button === document.activeElement), true, "Escape retains the session button focus");
  await description(userTitle, remote.name, remoteHint, remote.endpoint);
  await page.keyboard.press("Tab");
  const pin = row(userTitle).getByRole("button", { name: `置顶会话 · ${userTitle}`, exact: true });
  assert.equal(await pin.evaluate(button => button === document.activeElement), true, "the icon and tooltip add no Tab stop");
  await pin.blur();
  await page.setViewportSize(viewport);
  assert.deepEqual(await getSelection(), selectionBeforeTooltip, "viewing engine details does not change session or engine selection");
  assert.deepEqual(requests.slice(requestCountBeforeTooltip), [], "hover and keyboard engine details make no API request");

  releaseInitialStatus();
  const machineRunning = await checkIcon(machineTitle, "running");
  const idle = await checkIcon(userTitle, "idle");
  await checkIcon(missingTitle, "unavailable");
  await description(machineTitle, connection.name, localHint);
  await description(userTitle, remote.name, remoteHint, remote.endpoint);
  assert.equal(await row(machineTitle).getByText(connection.name, { exact: true }).count(), 0);
  assert.equal(await row(userTitle).getByText(remote.name, { exact: true }).count(), 0);

  const chosenColor = await page.evaluate(async remoteId => {
    const { engineDirectory } = await import("/src/services/engineSelection.ts");
    const { engineIconPalette, setEngineColorPreference } = await import("/src/stores/engineAppearance.ts");
    const remote = engineDirectory.value.items.value.find(item => item.connection_id === remoteId);
    if (!setEngineColorPreference(remote, "red")) throw new Error("Could not save fixture engine color preference");
    return engineIconPalette.find(option => option.id === "red").color;
  }, remote.connection_id);
  redGlyph = (await checkIcon(userTitle, "idle")).glyph[0].color;
  const chosenRGB = chosenColor.match(/[\da-f]{2}/gi).map(channel => parseInt(channel, 16));
  assert.deepEqual(redGlyph, [...chosenRGB, 255], "the preference colors the visible inner cloud");
  assert.notDeepEqual(redGlyph, idle.glyph[0].color, "remote preference changes the visible glyph color");
  assert.deepEqual((await checkIcon(machineTitle, "running")).glyph.map(part => part.color), machineRunning.glyph.map(part => part.color),
    "the remote preference leaves the local icon alone");
  assert.equal(await page.evaluate(() => window.__notifications.length), 0);

  const remoteDetails = await hoverEngine(userTitle, remote.name, remoteHint, remote.endpoint);
  await pollAt(1);
  await page.waitForFunction(() => window.__notifications.length === 1);
  await checkIcon(userTitle, "waiting");
  await row(userTitle).getByText("子代理待输入", { exact: true }).waitFor();
  assert.equal(await tooltip.innerText(), remoteDetails, "the open tooltip keeps the same engine information across the status poll");
  await description(userTitle, remote.name, remoteHint, remote.endpoint);
  await dismissHover();
  assert.deepEqual(await getSelection(), selectionBeforeTooltip);
  assert.equal(await row(machineTitle).getByText(/等待输入|待输入|等待授权|待授权/).count(), 0);
  await pollAt(2);
  await page.waitForFunction(() => window.__notifications.length === 2);
  const notices = await page.evaluate(() => window.__notifications);
  assert.notEqual(notices[0].identity, notices[1].identity);
  await pollAt(2);
  await pollAt(3);
  await row(userTitle).getByText("子代理待输入", { exact: true }).waitFor({ state: "hidden" });
  await checkIcon(userTitle, "running");
  assert.equal(await page.evaluate(() => window.__notifications.length), 2);
  await page.evaluate(() => window.__setStatusActive("user"));
  await pollAt(4);
  await page.waitForFunction(() => window.__notifications.some(item => item.kind === "done"));
  const unreadLight = await checkIcon(userTitle, "completed", { unread: true });
  await captureSidebar("static", "light");
  await setTheme("dark");
  const unreadDark = await checkIcon(userTitle, "completed", { unread: true });
  await checkIcon(machineTitle, "running");
  assert.notDeepEqual(unreadDark.ring.color, unreadLight.ring.color, "unread tracks the primary color across themes");
  await captureSidebar("static", "dark");
  await setTheme("light");
  await description(userTitle, remote.name, remoteHint, remote.endpoint);
  assert.equal(requests.some(request => request.path.endsWith("/mark-read")), false, "an active but unloaded conversation must not mark a completion read");
  for (const [phase, label] of [[5, "子代理待授权"], [6, "等待输入"], [7, "等待输入/授权"], [8, "等待输入"], [9, "子代理待输入/授权"]]) {
    await pollAt(phase);
    await iconState(userTitle, "waiting").waitFor();
    const attention = row(userTitle).getByText(label, { exact: true });
    await attention.waitFor();
    if (phase === 8) assert.match(await attention.getAttribute("title"), /子代理/);
  }
  await page.evaluate(async () => (await import("/src/composables/useLocale.ts")).setLocale("en"));
  await page.setViewportSize({ width: 320, height: 800 });
  const tag = row(userTitle).getByText("Subagent: input / approval", { exact: true });
  await tag.waitFor();
  const titleBox = await row(userTitle).locator(".session-title").boundingBox();
  const tagBox = await tag.boundingBox(), rowBox = await row(userTitle).boundingBox();
  assert.ok(titleBox.width >= 70, "the status Tag must preserve a readable session title");
  assert.equal(rowBox.height, (await row(machineTitle).boundingBox()).height, "a waiting session remains a single row");
  assert.ok(tagBox.x > titleBox.x && tagBox.x + tagBox.width <= rowBox.x + rowBox.width, "the status Tag stays on the right inside the row");
  await checkIcon(userTitle, "waiting", { unread: true });
  await page.evaluate(async () => (await import("/src/composables/useLocale.ts")).setLocale("zh-CN"));
  await pollAt(completionReadPhase);
  const read = await checkIcon(userTitle, "completed");
  assert.deepEqual(read.ring.color, idle.ring.color, "the read cursor restores the same neutral color as idle");
  assert.equal(read.ring.stroke, unreadLight.ring.stroke, "reading changes the ink and opacity of the same thin circle");
  await description(userTitle, remote.name, remoteHint, remote.endpoint);
  await page.evaluate(async () => {
    const { syncSessionStatusDocs } = await import("/src/composables/useSessionStatus.ts");
    const { useSessionSync } = await import("/src/composables/useSessionSync.ts");
    window.__statusSync = useSessionSync({ onStatus: syncSessionStatusDocs });
    await window.__statusSync.open("user", "m");
  });
  await page.waitForFunction(() => window.__observationFixture.activeSubscriptions() === 1);
  const publishAttention = (rev, pending) => page.evaluate(({ snapshot, rev, pending }) => {
    const attention = pending.map(({ agent_id, block_id }) => ({ agent_id, block_id, kind: "question" }));
    window.__observationFixture.update("user", {
      snapshot: { ...snapshot, rev, pending_blocks: pending, status_summary: { ...snapshot.status_summary, rev, attention } },
    });
  }, { snapshot: liveOpening.snapshot, rev, pending });
  await publishAttention(18, [{
    agent_id: "child", block_id: "live-question", call_id: "ask", run_id: "child-run",
    kind: "wait", deadline: null, block: { kind: "question", payload: { question: "Choose a destination" } },
  }]);
  await page.waitForFunction(() => window.__notifications.some(item => item.identity?.includes("live-question")));
  await pollAt(stalePoll);
  // The other session becomes idle in the same response carrying the stale question.
  await checkIcon(machineTitle, "idle");
  assert.equal(await row(machineTitle).locator(".session-select").getAttribute("aria-current"), null,
    "the running state also applies to an unselected session");
  await description(machineTitle, connection.name, localHint);
  await checkIcon(userTitle, "waiting");
  await row(userTitle).getByText("子代理待输入", { exact: true }).waitFor();
  await publishAttention(19, []);
  await checkIcon(userTitle, "running");
  await pollAt(stalePoll);
  await checkIcon(userTitle, "running");

  const assertRunningRing = (view, { unread = false } = {}) => {
    const { trace, ring, textPrimary, unreadSweep } = view;
    assert.ok(trace && trace.display !== "none", "a running session has a visible sweep");
    const radius = ring.box.width / 2;
    assert.ok(Math.abs(trace.minRadius - radius) < 0.05 && Math.abs(trace.maxRadius - radius) < 0.05,
      "the sweep stays on the ring radius");
    assert.ok(Math.abs(trace.angleFraction - 0.25) < 0.01, "the highlight follows one quarter of the full circle");
    assert.ok(trace.fill === "none" && trace.dash === "none" && trace.stroke > 0, "the highlight is a continuous stroke");
    assert.equal(trace.opacity, 1, "the gradient stops control opacity along the arc");
    const { gradient } = trace;
    assert.ok(gradient.local && gradient.unique, "the stroke resolves to exactly one gradient in this icon");
    assert.equal(gradient.units, "userSpaceOnUse");
    const expectedStops = [[0, 0], [0.45, 0.32], [1, 0.95]];
    const expectedInk = unread ? unreadSweep : textPrimary;
    assert.equal(gradient.stops.length, expectedStops.length);
    for (const [index, [offset, opacity]] of expectedStops.entries()) {
      const stop = gradient.stops[index];
      assert.ok(Math.abs(stop.offset - offset) < 0.001, `gradient stop ${index + 1} is at ${offset * 100}%`);
      assert.equal(stop.opacity, opacity);
      assert.equal(stop.color[3], expectedInk[3]);
      // Serialized computed colors and direct color-mix() can round to adjacent RGB bytes.
      assert.ok(stop.color.slice(0, 3).every((channel, i) => Math.abs(channel - expectedInk[i]) <= 1),
        `every stop uses the correct theme ink (${stop.color} vs ${expectedInk})`);
    }
    assert.equal(view.animations.length, 1, "only the outer sweep moves");
    const [animation] = view.animations;
    assert.ok(animation.onTrace && animation.css && animation.playState === "running");
    assert.deepEqual(animation.properties, ["transform"]);
  };
  await pollAt(remoteRunningPhase);
  assertRunningRing(await checkIcon(machineTitle, "running"));
  const remoteRunning = iconState(userTitle, "running");
  const light = await checkIcon(userTitle, "running");
  assertRunningRing(light);
  const traceSelector = `svg.engine-run-icon[data-engine-kind="manual_remote"][data-run-state="running"] ${sweepSelector}`;
  await page.waitForFunction(({ selector, transform }) => getComputedStyle(document.querySelector(selector)).transform !== transform,
    { selector: traceSelector, transform: light.trace.transform });
  await assertRenderedSweep(remoteRunning, 0, "light theme");

  await setTheme("dark");
  const dark = await checkIcon(userTitle, "running");
  assertRunningRing(dark);
  const brightness = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  assert.ok(brightness(dark.trace.gradient.stops[2].color) > brightness(light.trace.gradient.stops[2].color),
    "the neutral sweep brightens in the dark theme");
  await assertRenderedSweep(remoteRunning, 0.25, "dark theme");
  await setTheme("light");

  await pollAt(failedPhase);
  await checkIcon(userTitle, "failed");
  await pollAt(stoppedPhase);
  await checkIcon(userTitle, "stopped");

  // A new real run starts while the previous terminal result remains unread.
  await pollAt(unreadRunningPhase);
  const unreadRunning = await checkIcon(userTitle, "running", { unread: true });
  const localDuringUnread = await checkIcon(machineTitle, "running");
  assertRunningRing(unreadRunning, { unread: true });
  assertRunningRing(localDuringUnread);
  assert.notEqual(unreadRunning.trace.gradient.id, localDuringUnread.trace.gradient.id,
    "simultaneous running icons resolve their own neutral and unread gradients");
  await assertRenderedSweep(remoteRunning, 0.5, "light theme, unread");
  await captureSidebar("running", "light");
  await setTheme("dark");
  assertRunningRing(await checkIcon(userTitle, "running", { unread: true }), { unread: true });
  await assertRenderedSweep(remoteRunning, 0.75, "dark theme, unread");
  await captureSidebar("running", "dark");
  await setTheme("light");
  await hoverEngine(userTitle, remote.name, remoteHint, remote.endpoint);
  await description(userTitle, remote.name, remoteHint, remote.endpoint);
  await dismissHover();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await checkIcon(machineTitle, "running", { reducedMotion: true });
  await checkIcon(userTitle, "running", { reducedMotion: true, unread: true });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForFunction(selector => document.querySelector(selector).getAnimations().some(item => item.playState === "running"), traceSelector);

  await pollAt(offlinePhase);
  await checkIcon(machineTitle, "unavailable");
  await checkIcon(userTitle, "unavailable", { unread: true });
  await description(userTitle, remote.name, remoteHint, remote.endpoint);
  await description(missingTitle, unknownEngine, missingHint);
  assert.equal(await iconState(legacyTitle, "unknown").count(), 1);
  assert.equal(await page.locator('svg.engine-run-icon[data-run-state="unavailable"]').count(), 3);
  assert.deepEqual(errors, []);
  console.log("PASS session status: bound engine tooltips, compact glyphs, full faint track and running sweep, theme-aware unread/read, wait labels, notifications, SSE ordering and offline batch");
} catch (error) {
  console.error(JSON.stringify({ errors, requests: requests.slice(-12), body: await page?.locator("body").innerText().catch(() => "") }));
  throw error;
} finally {
  releaseInitialStatus();
  try { if (page) await closeFixturePage(page); }
  finally { await browser.close(); }
}
