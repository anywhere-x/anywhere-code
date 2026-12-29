// 头像图标池：来自 Lucide 0.468.0（ISC 许可，许可证见同目录 LICENSE）。
// 只保留路径本体，描边/线宽/颜色由 AgentAvatar 统一给。每个图标的无障碍名称是文案键 avatar.icon.<name>。
// 每个图标只能出现一次；新增时挑在 36px 下与现有图标能区分开的，并同步补一条中英文案。
// 按主题分组只是为了维护时好找；分配时整池一起用。
export const AVATAR_ICON_GROUPS = [
  // science
  { icons: ["flask-conical", "beaker", "test-tube", "flask-round", "pipette", "microscope", "atom", "dna", "radiation", "thermometer"] },
  // build
  { icons: ["terminal", "code", "bug", "cpu", "bot", "git-branch", "git-merge", "braces", "binary", "file-code", "wrench", "hammer", "settings-2", "sliders-horizontal", "package", "layers"] },
  // explore
  { icons: ["search", "telescope", "compass", "map", "radar", "crosshair", "target", "eye", "globe", "map-pin", "lightbulb", "zap"] },
  // docs
  { icons: ["book-open", "library", "scroll-text", "file-text", "folder-git", "database", "server", "clipboard-check", "graduation-cap"] },
  // guard
  { icons: ["shield-check", "shield-alert", "lock", "key-round", "scale", "gavel"] },
  // create
  { icons: ["pencil", "pen-tool", "brush", "scissors", "camera", "image", "film", "music", "guitar", "piano"] },
  // result
  { icons: ["trophy", "medal", "crown", "gem", "star", "flame", "rocket", "chart-line", "chart-pie"] },
  // time
  { icons: ["clock", "hourglass", "timer", "calendar-days", "history", "list-checks"] },
] as const;
export const AVATAR_ICONS = AVATAR_ICON_GROUPS.flatMap((group) => [...group.icons]);
export type AvatarIcon = (typeof AVATAR_ICONS)[number];
