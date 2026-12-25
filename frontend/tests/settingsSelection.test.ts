import assert from 'node:assert/strict'
import test from 'node:test'
import { effectScope, ref } from 'vue'
import {
  useProviderSelection,
  useResourceDetail,
} from '../src/components/settings/settingsSelection'

test('供应商目录加载、刷新、删除与清空后仍选择有效对象', () => {
  const scope = effectScope()
  try {
    scope.run(() => {
      const items = ref<Array<{ id: string; name: string }>>([])
      const selection = useProviderSelection(items)
      assert.equal(selection.selected.value, null)
      items.value = [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ]
      assert.equal(selection.selected.value?.id, 'a')
      selection.selectedId.value = 'b'
      items.value = [
        { id: 'b', name: 'B updated' },
        { id: 'a', name: 'A' },
      ]
      assert.equal(selection.selected.value?.name, 'B updated')
      items.value = [{ id: 'a', name: 'A' }]
      assert.equal(selection.selected.value?.id, 'a')
      items.value = []
      assert.equal(selection.selectedId.value, null)
      assert.equal(selection.selected.value, null)
    })
  } finally {
    scope.stop()
  }
})

test('新建供应商可以按返回的 ID 选中，不依赖名称或列表顺序', () => {
  const scope = effectScope()
  try {
    scope.run(() => {
      const items = ref([{ id: 'a', name: '同名' }])
      const selection = useProviderSelection(items)
      items.value = [
        { id: 'a', name: '同名' },
        { id: 'new', name: '同名' },
      ]
      selection.selectedId.value = 'new'
      assert.equal(selection.selected.value?.id, 'new')
      items.value = [...items.value].reverse()
      assert.equal(selection.selected.value?.id, 'new')
    })
  } finally {
    scope.stop()
  }
})

test('资源详情区分不同来源的同名资源，刷新后显示当前事实', () => {
  const scope = effectScope()
  try {
    scope.run(() => {
      const items = ref([
        { state_key: 'local/rule', name: 'same', content: 'local' },
        { state_key: 'external/rule', name: 'same', content: 'external' },
      ])
      const detail = useResourceDetail(items)
      detail.open(items.value[1])
      assert.equal(detail.selected.value?.content, 'external')
      items.value = items.value.map((item) => ({ ...item, content: `${item.content} updated` }))
      assert.equal(detail.selected.value?.content, 'external updated')
      assert.equal(detail.visible.value, true)
    })
  } finally {
    scope.stop()
  }
})

test('对象消失时关闭详情并通知，后续刷新不能自行重开', () => {
  const scope = effectScope()
  try {
    scope.run(() => {
      const item = { state_key: 'skill/a', name: 'A' }
      const items = ref([item])
      let removed = 0
      const detail = useResourceDetail(items, () => {
        removed++
      })
      detail.open(item)
      items.value = []
      assert.equal(detail.visible.value, false)
      assert.equal(removed, 1)
      items.value = [item]
      assert.equal(detail.visible.value, false)
      assert.equal(detail.selected.value, null)
      detail.open(item)
      detail.visible.value = false
      items.value = [{ ...item, name: 'updated' }]
      assert.equal(detail.visible.value, false)
      assert.equal(removed, 1)
    })
  } finally {
    scope.stop()
  }
})
