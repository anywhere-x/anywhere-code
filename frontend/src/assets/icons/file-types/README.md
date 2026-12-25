# 文件图标资源

anywhere 自维护的文件/目录图标，不再从 npm 覆盖拷贝。

- SVG 按图标名存放：`python.svg`、`yaml.svg`、`text.svg`（横线兜底）、`file.svg`…
- `icon-map.json`：扩展名 / 完整文件名 / 目录名 → 图标名
- 新增：放入对应 `.svg`，并在 `icon-map.json` 的 `fileExtensions` / `fileNames` / `folderNames` 登记
