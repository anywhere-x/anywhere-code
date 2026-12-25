import { computed, ref, watch, type Ref } from 'vue'

export function useProviderSelection<T extends { id: string }>(items: Ref<T[]>) {
  const selectedId = ref<string | null>(null)
  watch(
    items,
    (next) => {
      if (!next.some((item) => item.id === selectedId.value)) {
        selectedId.value = next[0]?.id ?? null
      }
    },
    { immediate: true, flush: 'sync' },
  )
  const selected = computed(() => items.value.find((item) => item.id === selectedId.value) ?? null)
  return { selectedId, selected }
}

export function useResourceDetail<T extends { state_key: string }>(
  items: Ref<T[]>,
  onRemoved?: () => void,
) {
  const selectedKey = ref<string | null>(null)
  let opener: Element | null = null
  const selected = computed(
    () => items.value.find((item) => item.state_key === selectedKey.value) ?? null,
  )
  const visible = computed({
    get: () => selected.value !== null,
    set: (value: boolean) => {
      if (!value) selectedKey.value = null
    },
  })
  watch(
    items,
    () => {
      if (selectedKey.value && !selected.value) {
        selectedKey.value = null
        onRemoved?.()
      }
    },
    { flush: 'sync' },
  )
  function open(item: T) {
    opener = typeof document === 'undefined' ? null : document.activeElement
    selectedKey.value = item.state_key
  }
  function restoreFocus(event: Event) {
    if (opener && !opener.isConnected) {
      event.preventDefault()
      document.querySelector<HTMLElement>('.settings-main')?.focus({ preventScroll: true })
    }
  }
  return { selected, visible, open, restoreFocus }
}
