<script lang="ts">
import { defineComponent, inject, onMounted, onUnmounted, type InjectionKey, type VNodeChild } from "vue";

export interface ToolHeaderTrailingSlot {
  render: () => VNodeChild;
  attach: () => void;
  detach: () => void;
}

/** A scoped header slot that passes through tool wrappers without changing their identity. */
export const toolHeaderTrailingKey: InjectionKey<ToolHeaderTrailingSlot> = Symbol("tool-header-trailing");

export default defineComponent({
  name: "ToolHeaderTrailing",
  setup() {
    const trailing = inject(toolHeaderTrailingKey, null);
    onMounted(() => trailing?.attach());
    onUnmounted(() => trailing?.detach());
    return () => trailing?.render() ?? null;
  },
});
</script>
