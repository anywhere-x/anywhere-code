<script lang="ts">
import { defineComponent, h, provide, ref, type Component, type PropType } from "vue";
import AiApprovalStatus from "./AiApprovalStatus.vue";
import { toolHeaderTrailingKey } from "./ToolHeaderTrailing.vue";
import type { AiApprovalView } from "../../view/aiApprovalView";

/** One persistent Vue root owns both the activity and tool card across every timeline revision. */
export default defineComponent({
  name: "ToolApprovalFrame",
  props: {
    target: { type: [Object, Function] as PropType<Component>, required: true },
    targetProps: { type: Object as PropType<Record<string, unknown>>, required: true },
    targetSlots: Function as PropType<() => Record<string, unknown>>,
    review: Object as PropType<AiApprovalView | null>,
  },
  setup(props) {
    const headerOutlets = ref(0);
    // The slot function and tool vnode key stay stable for the entire tool lifecycle.
    const renderResult = () => props.review
      ? h(AiApprovalStatus, { key: "result", view: props.review }) : null;
    provide(toolHeaderTrailingKey, {
      render: renderResult,
      attach: () => { headerOutlets.value++; },
      detach: () => { headerOutlets.value--; },
    });
    return () => h("div", { class: "tool-approval-frame" }, [
      h("div", { class: "tool-approval-card" }, [
        h("div", { class: "tool-approval-tool" }, [
          h(props.target, { ...props.targetProps, key: "tool" }, props.targetSlots?.() as never),
        ]),
        // Standalone custom cards without a header outlet retain a compact, in-flow result.
        !headerOutlets.value ? h("span", { class: "tool-approval-fallback" }, [renderResult()]) : null,
      ]),
    ]);
  },
});
</script>

<style scoped>
.tool-approval-card { display: flex; align-items: flex-start; }
.tool-approval-tool { flex: 1 1 auto; min-width: 0; }
.tool-approval-fallback { flex: none; display: inline-flex; padding-block: var(--space-0-5); }
</style>
