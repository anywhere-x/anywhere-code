#!/usr/bin/env bash
# Development launcher only. The application owns all data and identity initialization.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
unset data_root_arg engine_arg form_arg
while [[ $# -gt 0 ]]; do
  case "$1" in
    --web) form_arg="web"; shift ;;
    --app) form_arg="app"; shift ;;
    --engine)
      # Use the engine and device built from the sibling ../anywhere-harness instead of the
      # published platform packages. `build` builds them first; `restore` puts the published
      # pair back. Without this option nothing here touches node_modules.
      engine_arg="use"
      if [[ $# -ge 2 && "$2" != -* && -n "$2" ]]; then engine_arg="$2"; shift; fi
      shift ;;
    --engine=*) engine_arg="${1#--engine=}"; [[ -n "$engine_arg" ]] || engine_arg="use"; shift ;;
    --data)
      [[ $# -ge 2 && -n "$2" ]] || { echo "--data 需要路径" >&2; exit 2; }
      data_root_arg="$2"; shift 2 ;;
    --data=*) data_root_arg="${1#--data=}"; shift ;;
    --help|-h)
      echo "用法：./start.sh [--web|--app] [--data 路径] [--engine [build|restore]]"
      echo "启动形态："
      echo "  --web（默认）            后端 + 前端开发服务器，浏览器打开 http://127.0.0.1:9002。"
      echo "  --app                    已构建的桌面 App；需要 backend、frontend、desktop 的构建产物。"
      echo ""
      echo "开发数据默认位于 ~/.anywhere-code-dev；目录由应用创建。"
      echo ""
      echo "引擎与设备程序："
      echo "  （不带 --engine）       使用 backend/node_modules 里已安装的 npm 平台包。"
      echo "  --engine                把同级 ../anywhere-harness 已构建的引擎和设备拷进平台包再启动。"
      echo "  --engine build          先在 ../anywhere-harness 构建一次，再同上。"
      echo "  --engine restore        从备份恢复 npm 发布的引擎和设备，不启动。"
      exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done


# The engine and device come from the installed platform packages unless --engine is given.
# The replacement is done before the application starts; the application's own resolution of
# the programs is unchanged. `restore` replaces the files and exits without starting anything.
if [[ ${engine_arg+x} ]]; then
  case "$engine_arg" in
    build|use|restore) ;;
    *) echo "--engine 的参数只能是 build 或 restore，收到：$engine_arg" >&2; exit 2 ;;
  esac
  [[ -f "$ROOT/tools/local-engine.mjs" ]] || { echo "--engine：找不到 tools/local-engine.mjs" >&2; exit 2; }
  case "$engine_arg" in
    # restore replaces the files and exits without starting anything.
    restore) node "$ROOT/tools/local-engine.mjs" restore; exit $? ;;
    # `install build` builds the pair in the sibling harness first, then installs it.
    build) node "$ROOT/tools/local-engine.mjs" install build || { echo "未替换引擎和设备，未启动。" >&2; exit 1; } ;;
    *) node "$ROOT/tools/local-engine.mjs" install || { echo "未替换引擎和设备，未启动。" >&2; exit 1; } ;;
  esac
elif [[ -f "$ROOT/tools/local-engine.mjs" ]]; then
  # Only says where the installed engine and device came from. Without --engine nothing is replaced,
  # and a checkout without this helper starts exactly as it did before the helper existed.
  node "$ROOT/tools/local-engine.mjs" status || true
fi

# The app form starts the built desktop shell, which starts the backend itself. It needs the three
# build outputs; a missing one is reported with the command that produces it, before anything starts.
if [[ "${form_arg:-web}" == "app" ]]; then
  for artifact in backend/dist/index.js frontend/dist/index.html desktop/dist/main.js; do
    [[ -f "$ROOT/$artifact" ]] || { echo "--app：缺少构建产物 $artifact。先运行 npm --prefix backend run build、npm --prefix frontend run build、npm --prefix desktop run build。" >&2; exit 2; }
  done
  if [[ ${data_root_arg+x} ]]; then
    [[ -n "$data_root_arg" ]] || { echo "数据路径不能为空" >&2; exit 2; }
    export ANYWHERE_PRODUCT_DATA_ROOT="$data_root_arg"
  fi
  exec npm --prefix "$ROOT/desktop" start
fi

# An explicit --data is inherited by the supervisor and takes priority over .env.
if [[ ${data_root_arg+x} ]]; then
  [[ -n "$data_root_arg" ]] || { echo "数据路径不能为空" >&2; exit 2; }
  export ANYWHERE_PRODUCT_DATA_ROOT="$data_root_arg"
fi

exec node "$ROOT/tools/dev.mjs"
