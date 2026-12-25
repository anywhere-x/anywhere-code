import assert from "node:assert/strict";
import test from "node:test";

import {
  isSupportedUserImage,
  storedUserImageSrc,
  toGalleryItems,
  alignStoredImageForRequest,
} from "../src/types/userImages.ts";

test("剪贴板图片仅接受引擎支持的媒体类型", () => {
  assert.equal(isSupportedUserImage({ type: "image/png" } as File), true);
  assert.equal(isSupportedUserImage({ type: "image/jpeg" } as File), true);
  assert.equal(isSupportedUserImage({ type: "image/svg+xml" } as File), false);
  assert.equal(isSupportedUserImage({ type: "text/plain" } as File), false);
});

test("历史图片位置转换为产品文件读取 URL", () => {
  assert.equal(
    storedUserImageSrc({ location: { deviceId: "dev 1", path: "/tmp/a b.png" } }),
    "/api/files/get?deviceId=dev+1&path=%2Ftmp%2Fa+b.png",
  );
});

test("待消费 base64 图片直接生成 gallery 数据且过滤无来源项", () => {
  assert.deepEqual(toGalleryItems([
    { id: "one", name: "one.png", media_type: "image/png", data: "YWJj" },
    { id: "empty", name: "empty.png" },
  ]), [{
    id: "one",
    name: "one.png",
    src: "data:image/png;base64,YWJj",
  }]);
});

test("撤回后再发时 data URL 与 media_type 对齐", () => {
  const octet = alignStoredImageForRequest({
    id: "img_1",
    name: "shot.png",
    media_type: "image/png",
    data: "data:application/octet-stream;base64,YWJj",
  });
  assert.equal(octet.media_type, "image/png");
  assert.equal(octet.data, "data:image/png;base64,YWJj");

  const jpeg = alignStoredImageForRequest({
    id: "img_2",
    name: "shot.jpg",
    media_type: "image/png",
    data: "data:image/jpeg;base64,YWJj",
  });
  assert.equal(jpeg.media_type, "image/jpeg");
  assert.equal(jpeg.data, "data:image/jpeg;base64,YWJj");
});
