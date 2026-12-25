#!/usr/bin/env bash
# Development launcher only. The application owns all data and identity initialization.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
unset data_root_arg
while [[ $# -gt 0 ]]; do
  case "$1" in
    --data)
      [[ $# -ge 2 && -n "$2" ]] || { echo "--data 需要路径" >&2; exit 2; }
      data_root_arg="$2"; shift 2 ;;
    --data=*) data_root_arg="${1#--data=}"; shift ;;
    --help|-h)
      echo "用法：./start.sh [--data 路径]"
      echo "开发数据默认位于 ~/.anywhere-code-dev；目录由应用创建。"
      exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

# An explicit --data is inherited by the supervisor and takes priority over .env.
if [[ ${data_root_arg+x} ]]; then
  [[ -n "$data_root_arg" ]] || { echo "数据路径不能为空" >&2; exit 2; }
  export ANYWHERE_PRODUCT_DATA_ROOT="$data_root_arg"
fi

exec node "$ROOT/tools/dev.mjs"
