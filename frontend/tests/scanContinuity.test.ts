import assert from "node:assert/strict";
import test from "node:test";
import { vScan } from "../src/directives/scan.ts";

test("扫光标题与状态不变时，无关说明更新不改动画节点属性", () => {
  let writes = 0;
  const data: Record<string, string> = {};
  const classes = new Set<string>();
  const el = {
    textContent: "执行命令",
    dataset: new Proxy(data, { set(target, key, value) { writes++; target[String(key)] = value; return true; } }),
    closest: () => null,
    classList: { add(value: string) { writes++; classes.add(value); }, remove(value: string) { writes++; classes.delete(value); } },
    removeAttribute() { writes++; },
    hasAttribute: () => false,
    style: { removeProperty() { writes++; } },
  } as unknown as HTMLElement;
  const directive = vScan as { mounted: Function; updated: Function; unmounted: Function };
  directive.mounted(el, { value: true });
  const initial = writes;
  for (let i = 0; i < 50; i++) directive.updated(el, { value: true });
  assert.equal(writes, initial);
  assert.equal(data.scan, "执行命令");
  el.textContent = "查看日志";
  directive.updated(el, { value: true });
  assert.equal(writes, initial + 1, "标题变更只更新叠层文本，不重加动画类");
  directive.updated(el, { value: false });
  assert.equal(classes.has("is-scan"), false);
  directive.unmounted(el);
});
