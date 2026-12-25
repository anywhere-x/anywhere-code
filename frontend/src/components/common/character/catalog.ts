import states from "./grok/states.json";
import eyes from "./grok/eyes.json";

export const CHARACTER_BODIES = {
  blob: "sphere", pebble: "pebble", bean: "bean", egg: "egg",
  squircle: "squircle", tablet: "tablet", capsule: "capsule", cylinder: "cylinder",
  hex: "hex", gem: "gem", crystal: "crystal", wedge: "wedge",
  shield: "shield", dome: "dome", arch: "arch", cloud: "cloud",
  teardrop: "teardrop", leaf: "leaf", square: "square", sparkle: "sparkle",
  clover: "clover", flower: "starFlower", heart: "heartChubby", house: "house", star: "star6",
} as const;
export type CharacterShape = keyof typeof CHARACTER_BODIES;
export type CharacterBody = typeof CHARACTER_BODIES[CharacterShape];

export const CHARACTER_SHAPE_LABELS: Record<CharacterShape, string> = {
  blob: "圆团", pebble: "卵石", bean: "豆子", egg: "蛋形",
  squircle: "圆角方形", tablet: "扁方形", capsule: "胶囊", cylinder: "圆柱",
  hex: "六边形", gem: "宝石", crystal: "水晶", wedge: "楔形",
  shield: "盾牌", dome: "穹顶", arch: "拱门", cloud: "云朵",
  teardrop: "水滴", leaf: "叶片", square: "方块", sparkle: "星芒",
  clover: "四叶草", flower: "花朵", heart: "爱心", house: "小屋", star: "六角星",
};

export type CharacterState = keyof typeof states;
export type CharacterExpression = keyof typeof eyes;
export const CHARACTER_STATES = Object.keys(states) as CharacterState[];
export const CHARACTER_EXPRESSIONS = Object.keys(eyes) as CharacterExpression[];
export const CHARACTER_ACTIONS = [
  "Blocked_A",
  "Blocked_B",
  "Blocked_C",
  "Bodymoves_A",
  "Done_A",
  "Done_B",
  "Done_C",
  "Idle_A",
  "Idle_B",
  "Idle_D",
  "Logo_A",
  "Logo_B",
  "Marketing_A",
  "Marketing_B",
  "Marketing_C",
  "Marketing_D",
  "Rotation_A",
  "Rotation_B",
  "Rotation_C",
  "Streaming_A",
  "Streaming_B",
  "Streaming_C",
  "Working_A",
  "Working_B",
  "Working_C",
  "Working_D",
  "Working_E",
  "Working_F"
] as const;
export type CharacterAction = typeof CHARACTER_ACTIONS[number];
export type CharacterGesture = "spin" | "nod" | "bounce";
export const CHARACTER_STATE_LABELS: Record<CharacterState, string> = {
  "idle": "待机",
  "listening": "聆听",
  "thinking": "思考",
  "streaming": "输出中",
  "searching": "搜索",
  "reading": "阅读",
  "working": "工作中",
  "coding": "编写代码",
  "running": "运行命令",
  "computing": "使用远程电脑",
  "controlling": "控制本机",
  "waiting": "等待",
  "blocked": "等待用户处理",
  "finished": "已完成",
  "failed": "失败",
  "sleeping": "睡眠",
  "waking": "唤醒",
  "happy": "开心",
  "excited": "兴奋",
  "laughing": "大笑",
  "proud": "自豪",
  "curious": "好奇",
  "playful": "玩耍",
  "shy": "害羞",
  "surprised": "惊讶",
  "suspicious": "怀疑",
  "angry": "生气",
  "confused": "困惑",
  "sad": "难过",
  "drowsy": "困倦",
  "bored": "无聊",
  "scared": "害怕",
  "celebrate": "庆祝",
  "approving": "赞同",
  "orbit": "环绕",
  "radar": "雷达",
  "progress": "进度",
  "spawning": "生成",
  "loading": "加载",
  "dictating": "语音输入",
  "sending": "发送",
  "receiving": "接收",
  "uploading": "上传",
  "writing": "书写",
  "alerting": "提醒",
  "bouncing": "弹跳",
  "powering-down": "关机",
  "humming": "哼歌",
  "notifying": "通知",
  "dragging": "拖动",
  "logo": "标志展示",
  "showcase": "展示",
  "turntable": "旋转展示"
};
