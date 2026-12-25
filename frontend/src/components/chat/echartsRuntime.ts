import type * as ECharts from "echarts/core";

/** Use only supported public entries, retaining every chart/component/renderer from
 * the full ECharts build. Independent dynamic entries let Rollup keep shared runtime
 * dependencies acyclic instead of forcing mutually dependent directories into chunks.
 */
export async function loadEChartsRuntime(): Promise<typeof ECharts> {
  const [core, charts, components, features, renderers] = await Promise.all([
    import("echarts/core"),
    import("echarts/charts"),
    import("echarts/components"),
    import("echarts/features"),
    import("echarts/renderers"),
  ]);
  // Full components subsume the public Simple/Plain variants. Preserve the full build's
  // installers rather than registering a simple variant first and losing richer behavior.
  const fullComponents = Object.entries(components)
    .filter(([name]) => name !== "GridSimpleComponent" && name !== "LegendPlainComponent")
    .map(([, install]) => install);
  core.use([
    ...Object.values(renderers),
    ...Object.values(charts),
    ...fullComponents,
    ...Object.values(features),
  ]);
  return core;
}
