// 头像图标本体：逐个以原文导入，键名即图标名。由 index.ts 的清单派生；新增图标时在此补一行。
import icon_flask_conical from "./flask-conical.svg?raw";
import icon_beaker from "./beaker.svg?raw";
import icon_test_tube from "./test-tube.svg?raw";
import icon_flask_round from "./flask-round.svg?raw";
import icon_pipette from "./pipette.svg?raw";
import icon_microscope from "./microscope.svg?raw";
import icon_atom from "./atom.svg?raw";
import icon_dna from "./dna.svg?raw";
import icon_radiation from "./radiation.svg?raw";
import icon_thermometer from "./thermometer.svg?raw";
import icon_terminal from "./terminal.svg?raw";
import icon_code from "./code.svg?raw";
import icon_bug from "./bug.svg?raw";
import icon_cpu from "./cpu.svg?raw";
import icon_bot from "./bot.svg?raw";
import icon_git_branch from "./git-branch.svg?raw";
import icon_git_merge from "./git-merge.svg?raw";
import icon_braces from "./braces.svg?raw";
import icon_binary from "./binary.svg?raw";
import icon_file_code from "./file-code.svg?raw";
import icon_wrench from "./wrench.svg?raw";
import icon_hammer from "./hammer.svg?raw";
import icon_settings_2 from "./settings-2.svg?raw";
import icon_sliders_horizontal from "./sliders-horizontal.svg?raw";
import icon_package from "./package.svg?raw";
import icon_layers from "./layers.svg?raw";
import icon_search from "./search.svg?raw";
import icon_telescope from "./telescope.svg?raw";
import icon_compass from "./compass.svg?raw";
import icon_map from "./map.svg?raw";
import icon_radar from "./radar.svg?raw";
import icon_crosshair from "./crosshair.svg?raw";
import icon_target from "./target.svg?raw";
import icon_eye from "./eye.svg?raw";
import icon_globe from "./globe.svg?raw";
import icon_map_pin from "./map-pin.svg?raw";
import icon_lightbulb from "./lightbulb.svg?raw";
import icon_zap from "./zap.svg?raw";
import icon_book_open from "./book-open.svg?raw";
import icon_library from "./library.svg?raw";
import icon_scroll_text from "./scroll-text.svg?raw";
import icon_file_text from "./file-text.svg?raw";
import icon_folder_git from "./folder-git.svg?raw";
import icon_database from "./database.svg?raw";
import icon_server from "./server.svg?raw";
import icon_clipboard_check from "./clipboard-check.svg?raw";
import icon_graduation_cap from "./graduation-cap.svg?raw";
import icon_shield_check from "./shield-check.svg?raw";
import icon_shield_alert from "./shield-alert.svg?raw";
import icon_lock from "./lock.svg?raw";
import icon_key_round from "./key-round.svg?raw";
import icon_scale from "./scale.svg?raw";
import icon_gavel from "./gavel.svg?raw";
import icon_pencil from "./pencil.svg?raw";
import icon_pen_tool from "./pen-tool.svg?raw";
import icon_brush from "./brush.svg?raw";
import icon_scissors from "./scissors.svg?raw";
import icon_camera from "./camera.svg?raw";
import icon_image from "./image.svg?raw";
import icon_film from "./film.svg?raw";
import icon_music from "./music.svg?raw";
import icon_guitar from "./guitar.svg?raw";
import icon_piano from "./piano.svg?raw";
import icon_trophy from "./trophy.svg?raw";
import icon_medal from "./medal.svg?raw";
import icon_crown from "./crown.svg?raw";
import icon_gem from "./gem.svg?raw";
import icon_star from "./star.svg?raw";
import icon_flame from "./flame.svg?raw";
import icon_rocket from "./rocket.svg?raw";
import icon_chart_line from "./chart-line.svg?raw";
import icon_chart_pie from "./chart-pie.svg?raw";
import icon_clock from "./clock.svg?raw";
import icon_hourglass from "./hourglass.svg?raw";
import icon_timer from "./timer.svg?raw";
import icon_calendar_days from "./calendar-days.svg?raw";
import icon_history from "./history.svg?raw";
import icon_list_checks from "./list-checks.svg?raw";

/** 图标名 → SVG 路径本体。每个值都是随包发布的图标文件原文，从不包含任务文本或工具输入。 */
export const AVATAR_ICON_BODIES = {
  "flask-conical": icon_flask_conical,
  "beaker": icon_beaker,
  "test-tube": icon_test_tube,
  "flask-round": icon_flask_round,
  "pipette": icon_pipette,
  "microscope": icon_microscope,
  "atom": icon_atom,
  "dna": icon_dna,
  "radiation": icon_radiation,
  "thermometer": icon_thermometer,
  "terminal": icon_terminal,
  "code": icon_code,
  "bug": icon_bug,
  "cpu": icon_cpu,
  "bot": icon_bot,
  "git-branch": icon_git_branch,
  "git-merge": icon_git_merge,
  "braces": icon_braces,
  "binary": icon_binary,
  "file-code": icon_file_code,
  "wrench": icon_wrench,
  "hammer": icon_hammer,
  "settings-2": icon_settings_2,
  "sliders-horizontal": icon_sliders_horizontal,
  "package": icon_package,
  "layers": icon_layers,
  "search": icon_search,
  "telescope": icon_telescope,
  "compass": icon_compass,
  "map": icon_map,
  "radar": icon_radar,
  "crosshair": icon_crosshair,
  "target": icon_target,
  "eye": icon_eye,
  "globe": icon_globe,
  "map-pin": icon_map_pin,
  "lightbulb": icon_lightbulb,
  "zap": icon_zap,
  "book-open": icon_book_open,
  "library": icon_library,
  "scroll-text": icon_scroll_text,
  "file-text": icon_file_text,
  "folder-git": icon_folder_git,
  "database": icon_database,
  "server": icon_server,
  "clipboard-check": icon_clipboard_check,
  "graduation-cap": icon_graduation_cap,
  "shield-check": icon_shield_check,
  "shield-alert": icon_shield_alert,
  "lock": icon_lock,
  "key-round": icon_key_round,
  "scale": icon_scale,
  "gavel": icon_gavel,
  "pencil": icon_pencil,
  "pen-tool": icon_pen_tool,
  "brush": icon_brush,
  "scissors": icon_scissors,
  "camera": icon_camera,
  "image": icon_image,
  "film": icon_film,
  "music": icon_music,
  "guitar": icon_guitar,
  "piano": icon_piano,
  "trophy": icon_trophy,
  "medal": icon_medal,
  "crown": icon_crown,
  "gem": icon_gem,
  "star": icon_star,
  "flame": icon_flame,
  "rocket": icon_rocket,
  "chart-line": icon_chart_line,
  "chart-pie": icon_chart_pie,
  "clock": icon_clock,
  "hourglass": icon_hourglass,
  "timer": icon_timer,
  "calendar-days": icon_calendar_days,
  "history": icon_history,
  "list-checks": icon_list_checks,
} as const;
