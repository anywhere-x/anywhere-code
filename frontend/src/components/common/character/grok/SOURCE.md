# 角色资产

本目录从参考项目 Anywhere 的 `app/frontend/src/components/common/character/grok/` 引入，用于产品的小人头像。Anywhere 的来源说明记载其几何、眼睛与动作程序提取自 Grok Bot 0.70.2 安装包 `Grok Bot.app/Contents/Resources/app.asar` 的 `dist/renderer/assets/index.eager-platform-DUN5VkaE.js`。

- `runtime.js`：几何、眼睛插值、动作播放、变形及 SVG 输出程序。
- `clips.json`：28 段角色动作。
- `states.json`：状态到动作、表情和变形的映射。
- `eyes.json`：眼睛表情几何。
- `runtime.d.ts`：最小 TypeScript 类型边界。

`characterAnimator.ts` 锁定头像轮廓；`IdleCharacter.vue` 管理动画刷新，在隐藏、离屏、减少动态效果或卸载时停止。`AgentAvatar.vue` 将产品展示状态映射为角色状态。产品可配置 Anywhere 的全部 25 种形状与 11 种配色，并保留已有 purple 配色。主头像通过 appStorage 保存，动画默认开启，仅受系统减少动态效果、页面可见性与离屏状态约束；静态缩略图不播放动画。子智能体头像不可配置：只在对话界面按名称哈希生成形状与配色（`defaultAgentAvatar`），不落库，不进入引擎定义；子代理设置页不展示头像，行首用类别图标。

本地扩展：`runtime.js` 的 `renderFrame` 可选接收 `viewBox`，仅在序列化 SVG 前覆盖根 viewport，不改变几何或默认输出；同步上游时应保留此选项及 `runtime.d.ts` 声明。`characterAnimator.ts` 的 `fit: "avatar"` 按形状查固定 viewport，来源为 25 种形状、全部 15 段 Idle/Working/Done/Blocked 动作每 0.1 秒的浏览器 `getBBox()` 包围盒，四边至少保留 8 个源坐标单位。仅常用头像状态或这些动作启用，其他状态/动作保留原 viewport；运行时不测量 DOM、不扫描 SVG、不逐帧计算 framing。默认 `fit: "default"` 保留完整源画布。

验证：`node frontend/tests/run.mjs characterAvatarFraming.test.ts` 检查 25 形状 viewport 合法性、默认输出与几何不变、常用状态 frame 稳定和未采样状态/动作回退；该文件由前端默认 `test` 自动发现。
