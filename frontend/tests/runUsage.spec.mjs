import { test, expect } from "@playwright/test";
import { openChat } from "./fixtures/openChat.mjs";
import { observationOpening } from "./fixtures/sessionObservation.mjs";
import { closeFixturePage } from "./fixtures/browserPage.mjs";

test.use({ locale: "zh-CN", colorScheme: "dark", viewport: { width: 1100, height: 740 } });
for (const outcome of ["completed", "interrupted", "failed"]) {
  test("run metrics from streaming to " + outcome, async ({ page }) => {
    const id = "usage-session", agent_id = "agent_default@fixture-current-account";
    const session = { id, agent_id, title: id, group_name: null, project_path: null, pinned: 0, archived: 0, created_at: "", updated_at: "" };
    const large = outcome === "completed";
    const usage = large
      ? { prompt_tokens: 12500, completion_tokens: 1200, cached_tokens: 9375, cache_hit_rate: 0.75 }
      : { prompt_tokens: 512, completion_tokens: 42, cached_tokens: 384, cache_hit_rate: 0.75 };
    const agent = {
      model: { id: "fixture", name: "deepseek-flash", provider: "openai-chat", thinking_level: "high" },
      workspace: { id: "a", cwd: "/project", list: [{ id: "a", cwd: "/project", device: "local" }, { id: "b", cwd: "/repo", device: "remote" }] },
      context_usage: { window: 8192, compact_at: 6000, used: 700, basis: "usage", complete: true, reason: null },
      run_usage: usage, session_usage: { prompt_tokens: 1048576, completion_tokens: 131072, cached_tokens: 524288, cache_hit_rate: 0.5 },
      last_call: { first_token_ms: 130, tokens_per_s: 27.5 },
    };
    const run = { item_id: "r", run_id: "r", agent_id, kind: "run", started_at: Date.now()/1000, seq: 1, idx: 0, rev: 1 };
    const opening = observationOpening(id, agent_id, { agent, runId: "r", items: [run] });
    opening.preview = [{ item_id: "draft", run_id: "r", agent_id, kind: "thinking", started_at: run.started_at, step: 2,
      attempt: 1, ended_at: null, text: "检查", stats: { first_token_ms: 4900, output_tokens: 1, tokens_per_s: 0.2, estimated: true } }];
    const errors = await openChat(page, test.info().project.use.baseURL, [session], opening);
    const distribution = {
      session_id: id, agent_id, rev: 2, token_distribution: {
        basis: "usage", total_estimated: 700, complete: true, unattributed_tokens: 0,
        parts: ["system_prompt", "builtin_tools", "mcp_tools", "skills", "context"].map((kind, i) =>
          ({ kind, tokens_estimated: [200, 180, 150, 70, 100][i] })),
      },
    };
    await page.route("**/api/sessions/context_distribution**", route => route.fulfill({ json: distribution }));
    const tool = { title: "查找仓库", name: "search_repositories", description: "按关键词检索仓库。",
      input_schema: { type: "object", properties: { query: { type: "string" } } },
      output_schema: { type: "object", properties: { total: { type: "integer" } } } };
    const paths = { write: { allow: ["{workspace}", "{tmp}"], deny: [] }, read: { deny: [] } };
    await page.route("**/api/sessions/context_overview**", route => route.fulfill({ json: {
      ...distribution, projection_status: "available", main_agent_id: agent_id, main_agent_label: "开发助手",
      mounts: { is_main: true, agent_name: agent_id, agent_label: "开发助手",
        permission: { preset: "workspace_default", presence: "attended", attitude: "cautious", paths,
          device_paths: { remote: { ...paths, read: { deny: ["/private"] } } },
          rules: [{ tools: "Bash", decision: "ask", match: { command_contains: "git push" }, reason: "操作需要确认" }] },
        builtins: [{ name: "Read", title: "读取文件", description: "读取工作区文件", input_schema: {} }],
        mcps: [
          { name: "GitHub", transport: "http", status: "ok", tools: [tool, { ...tool, name: "read_file", title: "读取文件", description: "读取仓库中的文件。", output_schema: null }] },
          { name: "Time", transport: "stdio", status: "failed", reason: "授权已过期", tools: [] },
        ],
        skills: [{ name: "review", description: "检查变更风险与测试覆盖。", device: "local", path: "/project/skills/review" }],
        subagents: [{ name: "reader", label: "代码探索", description: "定位实现" }],
        rule_sections: [{ scope: "project", content: "关注边界条件" }],
      },
    } }));
    await page.route("**/api/tools/detail**", route => route.fulfill({ json: { name: "GitHub", scope: "global", config: { transport: "http" } } }));
    await page.route("**/api/skills/project**", route => route.fulfill({ json: { items: [
      { name: "review", scope: "project", description: "代码审查技能", location: { deviceId: "local", path: "/project/skills/review" }, editable: true },
    ] } }));
    await page.route("**/api/files/list**", route => route.fulfill({ json: { path: "/project/skills/review", entries: [{ name: "SKILL.md", type: "file" }] } }));
    await page.route("**/api/files/stat**", route => route.fulfill({ json: { type: "file", size: 12 } }));
    await page.route("**/api/files/read**", route => route.fulfill({ contentType: "text/plain", body: "# Review instructions" }));
    await page.waitForFunction(() => window.__observationFixture.activeSubscriptions() > 0);
    const bar = page.getByRole("group", { name: "运行状态" });
    const more = page.getByRole("button", { name: "本轮用量" });
    const card = page.getByRole("region", { name: "本轮用量" });
    await expect(bar.getByRole("group", { name: "每秒生成的 token 数" })).toContainText("0 Tok/s");
    const latency = bar.getByRole("group", { name: "首个 Token 耗时" });
    await expect(latency).toContainText("4.9 s");
    await expect(bar.getByRole("group", { name: "本会话累计 Token" })).toContainText("1.18M");
    const hitRate = bar.getByRole("group", { name: "本会话累计缓存命中率" });
    await expect(hitRate).toContainText("50.0%");
    await page.evaluate(({ id, agent_id }) => {
      window.__observationFixture.live(id, { agent_id, rev: 1, op: { append: {
        key: "draft", field: "text", text: "速度", offset: 2,
        stats: { first_token_ms: 4900, output_tokens: 100, tokens_per_s: 20, estimated: true },
      } } });
    }, { id, agent_id });
    await expect(bar).toContainText("20 Tok/s");
    await expect(hitRate).toContainText("50.0%");
    const motto = page.getByText("心之所向，无远弗届", { exact: true });
    await expect(motto).toHaveCount(0);
    await expect(more).toHaveCount(0);
    const composer = page.locator('.cm-content[contenteditable="true"]').first();
    const [barBox, composerBox] = await Promise.all([bar.boundingBox(), composer.boundingBox()]);
    expect(barBox.y).toBeGreaterThan(composerBox.y + composerBox.height);
    expect(await hitRate.evaluate(e => parseFloat(getComputedStyle(e).fontSize))).toBeLessThan(13);
    if (outcome === "completed") {
      await page.screenshot({ animations: "disabled", path: test.info().outputPath("running.png") });
    }
    const finished = observationOpening(id, agent_id, { agent: { ...agent, run_usage: null, last_call: { first_token_ms: 4900, duration_ms: 5000, completion_tokens: 100, tokens_per_s: 20 }, rev: 2 } });
    const terminal = { ...run, outcome, usage, rev: 3, ended_at: run.started_at + 1,
      stop_reason: { kind: outcome, text: outcome === "failed" ? "示例错误" : "" } };
    await page.evaluate(({ id, snapshot, terminal }) => {
      window.__observationFixture.update(id, { snapshot, upsert_items: [terminal] });
    }, { id, snapshot: finished.snapshot, terminal });
    await expect(bar).toBeVisible();
    await expect(bar).not.toContainText("上次");
    await expect(latency).toContainText("4.9 s");
    await expect(bar.getByRole("group", { name: "每秒生成的 token 数" })).toContainText("20 Tok/s");
    await expect(hitRate).toContainText("50.0%");
    await expect(motto).toHaveCount(0);
    expect((await bar.boundingBox()).y).toBe(barBox.y);
    await expect(more).toBeVisible();
    await expect(more).not.toHaveAttribute("title");
    await expect(card).toHaveCount(0);
    await expect(page.getByText("75.0%", { exact: true })).toHaveCount(0);
    const time = page.locator("time").last();
    await expect(time).toBeVisible();
    if (outcome === "failed") await expect(page.getByText("示例错误")).toBeVisible();
    if (large) await page.screenshot({ animations: "disabled", path: test.info().outputPath("run-usage.png") });
    await more.hover();
    await expect(more).toHaveCSS("cursor", "pointer");
    await expect(card).toBeVisible();
    const copy = page.getByRole("button", { name: "复制回复", exact: true });
    await expect(copy).toBeVisible();
    const [anchor, timeBox, copyBox, tip] = await Promise.all([
      more.boundingBox(), time.boundingBox(), copy.boundingBox(), card.boundingBox(),
    ]);
    expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(copyBox.x);
    expect(copyBox.x + copyBox.width).toBeLessThanOrEqual(anchor.x);
    expect(tip.y).toBeGreaterThan(anchor.y + anchor.height);
    const centered = anchor.x + (anchor.width - tip.width) / 2;
    const available = page.viewportSize().width - tip.width - 12;
    expect(Math.abs(tip.x - Math.min(centered, available))).toBeLessThan(1);
    await expect(card.getByRole("term")).toHaveText(["输入 Token", "输出 Token", "缓存命中率"]);
    await expect(card.getByRole("definition")).toHaveText(large ? ["12.5K", "1.2K", "75.0%"] : ["512", "42", "75.0%"]);
    await expect(card).toContainText("缓存命中率越高，整体成本越低。");
    await card.hover();
    await expect(card).toBeVisible();
    if (large) await page.screenshot({ path: test.info().outputPath("usage-card.png") });
    await time.hover();
    await expect(card).toHaveCount(0);
    await more.click();
    await time.hover();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await expect(card).toBeVisible();
    await more.click();
    await expect(card).toHaveCount(0);
    await more.click();
    await time.click();
    await expect(card).toHaveCount(0);
    await more.focus();
    await expect(card).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await page.getByRole("button", { name: /上下文窗口/ }).first().hover();
    const popover = page.getByRole("tooltip");
    await expect(popover).not.toContainText("按模型用量校准");
    const occupancy = popover.getByRole("region", { name: "上下文窗口" });
    const cumulative = popover.getByRole("region", { name: "本会话累计" });
    await expect(occupancy).toContainText("700");
    await expect(occupancy).toContainText("系统提示词");
    await expect(occupancy).not.toContainText("本会话累计");
    await expect(cumulative).toContainText("1.05M");
    await expect(cumulative).toContainText("131.07K");
    const [windowBox, sessionBox] = await Promise.all([occupancy.boundingBox(), cumulative.boundingBox()]);
    expect(sessionBox.y).toBeGreaterThanOrEqual(windowBox.y + windowBox.height - 1);
    await expect(page.getByRole("region", { name: "本会话累计" })).toContainText("50.0%");
    if (outcome === "completed") {
      await popover.screenshot({ animations: "disabled", path: test.info().outputPath("context-usage.png") });
      await page.getByRole("button", { name: /上下文窗口/ }).first().click();
      const overview = page.getByRole("dialog").filter({ hasText: "上下文窗口" });
      await expect(popover).toHaveCount(0);
      await expect(overview).toContainText("开发助手");
      await expect(overview).toContainText("/repo");
      await expect(overview).toContainText("STDIO");
      await expect(overview).toContainText("授权已过期");
      await overview.getByText("GitHub", { exact: true }).click();
      await expect(overview).toContainText("来源 · 全局");
      await page.mouse.move(1, 1);
      await page.setViewportSize({ width: 1100, height: 1050 });
      await overview.screenshot({ animations: "disabled", path: test.info().outputPath("context-overview.png") });
      await overview.getByRole("button", { name: "完整权限策略表" }).click();
      const policy = page.getByRole("dialog", { name: "完整权限策略表" });
      await expect(policy).toContainText("git push");
      await expect(policy).toContainText("/private");
      await policy.screenshot({ animations: "disabled", path: test.info().outputPath("policy.png") });
      await page.keyboard.press("Escape");
      await expect(policy).toHaveCount(0);
      await overview.getByRole("button", { name: /search_repositories/ }).click();
      const schema = page.getByRole("dialog", { name: "查找仓库" });
      await expect(schema).toContainText("Input Schema");
      await expect(schema).toContainText("Output Schema");
      await expect(schema).toContainText("total");
      await schema.screenshot({ animations: "disabled", path: test.info().outputPath("schema.png") });
      await page.keyboard.press("Escape");
      await expect(schema).toHaveCount(0);
      await overview.getByRole("button", { name: /read_file/ }).click();
      await expect(page.getByRole("dialog", { name: "读取文件" })).toContainText("服务未声明");
      await page.keyboard.press("Escape");
      await overview.getByRole("button", { name: /review/ }).click();
      const preview = page.getByRole("dialog", { name: "review" });
      await expect(preview).toContainText("SKILL.md");
      await expect(preview).toContainText("只读");
      await page.keyboard.press("Escape");
      await expect(preview).toHaveCount(0);
      await overview.getByText("上下文窗口", { exact: false }).first().click();
      await expect(overview).toContainText("系统提示词");
      await expect(overview).toContainText("700");
      await expect(overview).not.toContainText("按模型用量校准");
      await expect(overview).not.toContainText("估算用量");
      await page.setViewportSize({ width: 410, height: 820 });
      await expect.poll(() => overview.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientWidth <= window.innerWidth)).toBe(true);
      await overview.screenshot({ animations: "disabled", path: test.info().outputPath("overview-narrow.png") });
    }
    expect(errors).toEqual([]);
    await closeFixturePage(page);
  });
}

test("idle strip starts empty and keeps the previous call through the next run", async ({ page }) => {
  const id = "fresh-session", agent_id = "agent_default@fixture-current-account";
  const session = { id, agent_id, title: id, group_name: null, project_path: null, pinned: 0, archived: 0, created_at: "", updated_at: "" };
  const errors = await openChat(page, test.info().project.use.baseURL, [session], observationOpening(id, agent_id));
  await page.waitForFunction(() => window.__observationFixture.activeSubscriptions() > 0);
  const strip = page.getByRole("group", { name: "运行状态" });
  const cache = strip.getByRole("group", { name: "本会话累计缓存命中率" });
  await expect(cache).toContainText("—");
  await expect(strip).toContainText("— Tok/s");
  await expect(page.getByText("心之所向，无远弗届", { exact: true })).toHaveCount(0);
  const update = fields => page.evaluate(({ id, fields }) => window.__observationFixture.agent(id, fields), { id, fields });
  const speed = strip.getByRole("group", { name: "每秒生成的 token 数" });
  const ttft = strip.getByRole("group", { name: "首个 Token 耗时" });
  const total = strip.getByRole("group", { name: "本会话累计 Token" });
  await expect(ttft).toContainText("—");
  await expect(total).toContainText("—");
  const left = async () => (await ttft.boundingBox()).x;
  await page.evaluate(() => document.fonts.ready);
  const initial = await left();
  await update({
    status: "idle", last_call: { tokens_per_s: 32.1, first_token_ms: 350 },
    session_usage: { prompt_tokens: 200, completion_tokens: 10, cached_tokens: 100, cache_hit_rate: 0.5 },
  });
  await expect(cache).toContainText("50.0%");
  await expect(strip).toContainText("32 Tok/s");
  await expect(ttft).toContainText("0.4 s");
  await expect(total).toContainText("210");
  await update({ status: "running", run_id: "next", run_usage: null });
  await expect(cache).toContainText("50.0%");
  await expect(strip).toContainText("32 Tok/s");
  await expect(ttft).toContainText("0.4 s");
  await expect(total).toContainText("210");
  await update({
    status: "idle", last_call: { tokens_per_s: 48.5 },
    session_usage: { prompt_tokens: 500, completion_tokens: 20, cached_tokens: 300, cache_hit_rate: 0.6 },
  });
  await expect(cache).toContainText("60.0%");
  await expect(strip).toContainText("49 Tok/s");
  expect(await left()).toEqual(initial);
  for (const width of [1100, 410]) {
    await page.setViewportSize({ width, height: 740 });
    // Finish responsive layout transitions before measuring the numeric updates.
    await strip.screenshot({ animations: "disabled" });
    const before = await left();
    const bounds = await strip.boundingBox();
    expect(bounds.height).toBeLessThanOrEqual(21);
    expect(before - bounds.x).toBeLessThanOrEqual(21);
    expect(await cache.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeLessThanOrEqual(10);
    if (width === 410) expect(bounds.width).toBeLessThanOrEqual(400);
    let compact;
    for (const [rate, hits, label, value] of [
      [1.1, 0, "0.0%", "1"],
      [999.9, 1000, "100.0%", "1K"],
      [144.7, 929, "92.9%", "145"],
      [12340, 999, "99.9%", "12K"],
      [1240000, 900, "90.0%", "1M"],
      [123450000, 750, "75.0%", "123M"],
    ]) {
      await update({
        last_call: { tokens_per_s: rate, first_token_ms: 1000 },
        session_usage: { prompt_tokens: 1000, completion_tokens: 20, cached_tokens: hits, cache_hit_rate: hits / 1000 },
      });
      await expect(cache).toContainText(label);
      await expect(speed).toContainText(value + " Tok/s");
      expect(await left()).toEqual(before);
      const [cacheBox, speedBox, numberBox] = await Promise.all([
        cache.boundingBox(), speed.boundingBox(), speed.getByText(value, { exact: true }).boundingBox(),
      ]);
      await expect(ttft).toContainText("1.0 s");
      const [ttftBox, totalBox] = await Promise.all([ttft.boundingBox(), total.boundingBox()]);
      expect(speedBox.x).toBeGreaterThan(ttftBox.x + ttftBox.width);
      expect(totalBox.x).toBeGreaterThan(speedBox.x + speedBox.width);
      expect(cacheBox.x).toBeGreaterThan(totalBox.x + totalBox.width);
      expect(bounds.x + bounds.width - cacheBox.x - cacheBox.width).toBeCloseTo(16);
      expect(cacheBox.y).toBeCloseTo(ttftBox.y);
      expect(numberBox.x - speedBox.x).toBeCloseTo(15);
      if (value === "1") compact = { cache: cacheBox.width, speed: speedBox.width };
      if (value === "1K") {
        expect(cacheBox.width).toBeGreaterThan(compact.cache);
        expect(speedBox.width).toBeGreaterThan(compact.speed);
      }
      if (rate === 144.7) {
        await strip.screenshot({ animations: "disabled", path: test.info().outputPath("strip-" + width + ".png") });
      }
      for (const number of [cache.getByText(label, { exact: true }), speed.getByText(value, { exact: true })]) {
        expect(await number.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
    }
  }
  expect(errors).toEqual([]);
  await closeFixturePage(page);
});

test("main and side chat align their compact metrics below the composer", async ({ page }) => {
  await page.setViewportSize({ width: 1460, height: 740 });
  const id = "aligned-composers", agent_id = "agent_default@fixture-current-account";
  const session = { id, agent_id, title: id, group_name: null, project_path: null, pinned: 0, archived: 0, created_at: "", updated_at: "" };
  const agent = { last_call: { tokens_per_s: 85, first_token_ms: 1200 }, session_usage: { prompt_tokens: 1000, completion_tokens: 12, cached_tokens: 834, cache_hit_rate: 0.834 } };
  const errors = await openChat(page, test.info().project.use.baseURL, [session], observationOpening(id, agent_id, { agent }));
  const toggle = page.getByRole("button", { name: /^(展开侧栏|收起侧栏)$/ });
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  const side = page.getByRole("button", { name: "侧聊", exact: true });
  if (!await side.isVisible()) await page.getByRole("button", { name: "新建标签页", exact: true }).click();
  await side.click();
  const groups = page.getByRole("group", { name: "运行状态" });
  await expect(groups).toHaveCount(2);
  await expect(groups.first()).toContainText("85 Tok/s");
  await expect(groups.last()).toContainText("— Tok/s");
  await page.screenshot({ animations: "disabled", path: test.info().outputPath("main-side.png") });
  const [mainBar, sideBar] = await Promise.all([groups.first().boundingBox(), groups.last().boundingBox()]);
  expect(Math.abs(mainBar.y - sideBar.y)).toBeLessThanOrEqual(1);
  expect(mainBar.height).toBe(sideBar.height);
  expect(errors).toEqual([]);
  await closeFixturePage(page);
});
