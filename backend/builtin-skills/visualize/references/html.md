# HTML 交互演示与界面效果图

## 当前展示能力

- 答复使用 `html` 围栏，内部写 HTML 片段，可包含 `<style>` 和 `<script>`；不需要再写外层文档标签。
- 需要展示已保存的 `.html` 效果时，先按[文件嵌入](show.md)判断是否使用 `show`；仅保存或交付文件时使用普通文件链接。
- 产品在独立源的沙箱 iframe 中运行脚本，允许局部按钮、参数和内容切换。
- 沙箱不能读取宿主 DOM、应用 Store、桌面桥接、登录态或其它卡片的内容。
- 不依赖 `localStorage`、相对文件资源、父窗口接口或未声明的第三方库。
- 默认自包含、无外部请求；确需外部资源时先确认实际环境能力与任务范围，不承诺自动联网或持久保存交互状态。

## 卡片回答

复用模板时只更新数据，直接用 [show](show.md#语法) 引用本次文件。以下绑定只在编写模板时使用。

将能修改答案的原生控件放在同一 `<fieldset disabled>` 里，保留一个带 `data-anywhere-confirm` 的按钮。在元素后调用一次 `anywhere_card`。产品负责绑定、等待、重复提交保护和只读状态。

```html
<fieldset disabled>
  <input aria-label="选项" placeholder="填写选择">
  <button type="button" data-anywhere-confirm>确定选择</button>
</fieldset>
<script>
  const field = document.querySelector('input');
  const update = anywhere_card({
    initial: null,
    render: value => { field.value = value?.label ?? ''; },
    result: value => ({ text: `我选择${value.label}` })
  });
  field.oninput = () => update(field.value.trim() ? { label: field.value } : null);
</script>
```

- `update(value)` 只改草稿。传 `null` 时确认按钮不可用。有效答案用非空 JSON 对象或字符串，序列化后最多 8192 个字符。
- `render(value)` 在当前脚本初始化完成后首次执行，重开时直接收到已确认的数据。初始显示和回显都在这里更新已有元素，避免再单独绘制空状态。用它恢复筛选、列表高亮、表单、详情和实际计算结果。动画、随机抽取和网络请求放在操作事件里，避免回显重播。
- 确认按钮的点击由产品处理。只读详情可以放在 `fieldset` 外。若需区分结果外观，使用 `html[data-anywhere-status="answered"]` 和 `html[data-anywhere-status="skipped"]`。手动回复或确认别的卡片时，本卡片收到空选择并锁定。

### 确认结果

`result(value)` 在用户确认时返回 `{ text, html }`。只需要文字时省略 `html`。旧模板的 `text(value)` 仍可用。

- `text` 是非空纯文本。模型、复制、编辑和搜索使用它。写明实际选择及必要的上下文，例如选项编号。不要拼入用于展示的 HTML。
- `html` 是可选的静态 HTML 片段，最多 16384 个字符。只在紫色气泡内展示，布局由模板决定。用 `div`、`span`、`strong`、`small` 等元素搭配内联 `style` 排版。用户应能看清决定及关键条件。用 `textContent` 或转义后的文本填入动态值。
- 颜色、背景、边框、字号和圆角使用下表的主题变量，保留 `var(...)` 表达式，不要把当前计算出的颜色写进结果。用 `background-color` 设置底色。可用 `flex`、`grid`、间距和字重。脚本、事件、外部资源、交互控件、定位及样式表不参与结果渲染。
- `update(value)` 的完整数据只用于恢复原卡片。需要模型知道的字段写入 `text`。三个部分都会随消息保存，避免写入凭据或私密信息。

```js
result(value) {
  const name = document.createElement('strong');
  name.style.color = 'var(--md-color-text)';
  name.textContent = value.name;
  return {
    text: `选用${value.name}，编号 ${value.id}`,
    html: `<div style="display:flex;align-items:center;gap:8px">
      <span style="color:var(--md-color-primary)">✓</span>${name.outerHTML}
    </div>`
  };
}
```

[完整模板示例](../assets/lunch.html) 将可替换的输入数据与交互脚本分开。

## 主题

宿主传入当前 `color-scheme` 和 `--md-*` 变量，主题切换时更新样式，局部页面状态保留。
优先使用下面的配对；指定后备色时同样使用 `light-dark()`。

| 用途 | 变量 |
|---|---|
| 主文字 / 次要文字 | `--md-color-text` / `--md-color-text-light` |
| 内容表面 / 背景 / 强调表面 | `--md-color-bg-light` / `--md-color-bg` / `--md-color-bg-heavy` |
| 整条边框 / 强调 / 错误 | `border:var(--md-bd)` / `--md-color-primary` / `--md-color-error` |
| 正文 / 小字 / 圆角 | `--md-font-size` / `--md-font-size-s` / `--md-radius` |
| 数据系列 | `--md-chart-color-1` 至 `--md-chart-color-6` |

- 界面效果图也可定义自己的根作用域变量，例如 `--demo-surface: light-dark(#fff, #242427)`，保留产品设计语言。
- 外围透明，实际卡片、菜单和弹层使用不透明表面，防止文字与后面的内容叠在一起。
- 不假定宿主的 `.dark` 类存在于 iframe 内；不使用系统媒体查询代替产品选定的主题。
- Canvas 等绘图库不能直接解析 CSS 变量时，先读计算后的颜色，主题变化后重新绘制。

## 高度、边界与弹层

宿主根据内容高度调整 iframe；默认内部无滚动条，当前普通预览高度上限为 10000px。
这个数值是渲染器当前默认值，不是应填满的目标，也不保证其它展示环境使用同一上限。

- 根内容放在正常文档流中；外层用 `width:100%`、`min-width:0` 和 `box-sizing:border-box`。
- 避免外层固定宽高、`100vh`、`min-height:100vh` 和 `position:fixed`；iframe 高度不能用来反向撑内容。
- 阴影、绝对定位弹层、变换和悬浮提示可能超出参与测量的布局边界，不能假定宿主会把它们全部算进高度。
- 菜单优先展开在文档流中，或为它预留空间；向可用空间内翻转，避免伸出 iframe 或被祖先 `overflow:hidden` 裁掉。
- 自适应高度不会突破 iframe 边界；不要声称提高 `z-index` 就能覆盖外面的聊天界面。
- 长内容采用分页、折叠或分图，不依赖超长画布；横向空间不足时换行或堆叠。

## 编写与方案比较

- 每个片段一个独立根 ID，CSS 与元素查询限定在该根内。
- 脚本在内容之后执行，不依赖 `document.currentScript` 找根节点。
- 对备选方案可使用片段内的原生按钮切换；没有宿主轮播或批注 API 时自行实现必要的局部切换。
- 不加载另一套 ECharts 或 Mermaid 来重复原生围栏能力；只有确需自定义联动时才考虑组合。
- 使用 inline SVG 画数据或简单结构时提供 `viewBox` 和可访问描述，图标优先复用任务已提供的资源。

## 最小示例

下面演示局部展开、主题适配和内容高度变化。复制到答复的 `html` 围栏中即可；目录是示例数据。

```html
<style>
#workspace-demo { color:var(--md-color-text, light-dark(#242428,#ededf0)); font:14px/1.5 system-ui,sans-serif; }
#workspace-demo * { box-sizing:border-box; }
#workspace-demo .surface { width:100%; padding:12px; border:var(--md-bd); border-radius:12px; background:var(--md-color-bg-light, light-dark(#fff,#242427)); }
#workspace-demo button { display:flex; flex-wrap:wrap; gap:6px; align-items:center; width:100%; padding:8px; border:0; border-radius:6px; background:var(--md-color-bg-heavy, light-dark(#f1f1f4,#343439)); color:inherit; font:inherit; text-align:left; cursor:pointer; }
#workspace-demo button:focus-visible { outline:2px solid var(--md-color-primary, light-dark(#365bb4,#a9c2ff)); outline-offset:2px; }
#workspace-demo .caret { margin-left:auto; }
#workspace-demo .detail { padding:10px 8px 0; overflow-wrap:anywhere; }
#workspace-demo [hidden] { display:none; }
</style>
<section id="workspace-demo" aria-label="工作空间示例">
  <div class="surface">
    <button type="button" aria-expanded="false" aria-controls="workspace-demo-detail">
      <span>前端 · frontend</span><span class="caret" aria-hidden="true">⌄</span>
    </button>
    <div id="workspace-demo-detail" class="detail" hidden>
      <div>示例设备：开发机</div>
      <div>/workspace/example/frontend</div>
    </div>
  </div>
</section>
<script>
(() => {
  const root = document.getElementById('workspace-demo');
  const button = root.querySelector('button');
  const detail = root.querySelector('.detail');
  button.addEventListener('click', () => {
    const expanded = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(expanded));
    detail.hidden = !expanded;
  });
})();
</script>
```
