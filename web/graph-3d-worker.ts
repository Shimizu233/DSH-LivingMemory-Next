/* ================================================================
   graph-3d-worker.ts — 3D 星系布局 Worker

   协议（与 graph-3d.ts 一一对应）：
     入站：{ generation, nodes, links, adjacency }
     出站：{ generation, positions, indices, overviewCount, hubs, communityIds,
             communityRadii, galaxyTypes, parents, order, frames, ranges,
             bundlePairs, bundleWeights, layoutMs }

   注意：这个文件的产物被 esbuild 打成 IIFE 字符串，注入进主 bundle 的
   __GRAPH_3D_WORKER_SOURCE__，主线程用 Blob + ObjectURL 起 Worker。
   —— AstrBot 的插件页跑在不透明 origin 里，不能用 `new Worker("...js")`
   走相对路径，所以必须走 Blob。

   分片迭代：一次 tick 8 步就让出事件循环，主线程有活干、页面不冻。
   */
import { createSimulation, communityRelations } from "./graph-3d-core.js";

/** 主线程 → Worker。 */
export interface LayoutRequest {
  generation?: number;
  nodes: Array<{
    id: number;
    type: string;
    size: number;
    weight?: number;
    community: number;
    atomType?: string;
  }>;
  links: Array<{ source: number; target: number; weight: number }>;
  adjacency: number[][];
}

let timer: ReturnType<typeof setTimeout> | undefined;

/* Worker 里 self 的类型是 DedicatedWorkerGlobalScope（lib.webworker），
   但本项目编译 lib 只有 DOM；这里用窄接口声明，避免全局类型冲突。 */
const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<LayoutRequest>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

workerScope.onmessage = ({ data }: any) => {
  try {
  /* 新请求进来先取消上一轮分片，防止旧布局把新图盖掉。 */
  clearTimeout(timer);
  if (!data.nodes.length) return;
  const started = performance.now();

  const request = data as unknown as Parameters<typeof createSimulation>[0];
  if (!Array.isArray(request.nodes) || !Array.isArray(request.links) || !Array.isArray(request.adjacency)) {
    throw new Error('3D Worker 输入缺少 nodes/links/adjacency');
  }
  for (const [index, link] of request.links.entries()) {
    if (!link || link.source == null || link.target == null || !Number.isFinite(Number(link.source)) || !Number.isFinite(Number(link.target))) {
      throw new Error(`3D Worker 第 ${index} 条边缺少有效 source/target`);
    }
  }
  if (request.adjacency.length !== request.nodes.length) {
    throw new Error(`3D Worker adjacency 数量 ${request.adjacency.length} 与节点数量 ${request.nodes.length} 不一致`);
  }
  const { simulation, nodes, iterations, communities, communityLinks, hierarchy, frames } = createSimulation(request);
  const { parents, order } = hierarchy;
  const { indices, overviewCount, ranges } = communityRelations(request, nodes, communities.length, parents);

  /* 星系间的「潮汐桥」：取权重最高的若干条社区间连线（最多 80 条），
     主线程用它画弯曲的连接弧和沿岸星流。 */
  const bundles = communityLinks.slice().sort((a: any, b: any) => b.weight - a.weight).slice(0, Math.min(80, communities.length * 2));
  const bundlePairs = new Uint16Array(bundles.flatMap((link: any) => [link.source, link.target]));
  const bundleWeights = new Float32Array(bundles.map((link: any) => link.weight));

  let remaining = iterations;

  function step(this: any): void {
    try {
    const count = Math.min(8, remaining);
    simulation.tick(count);
    remaining -= count;
    /* 还有剩余迭代就排到下一轮宏任务，把主线程让出去。 */
    if (remaining) { timer = setTimeout(step, 0); return; }

    const positions = new Float32Array(nodes.length * 3);
    const communityIds = new Uint16Array(nodes.length);
    const hubs = new Uint32Array(communities.length), communityRadii = new Float32Array(communities.length);
    const galaxyTypes = new Uint8Array(communities.length);
    nodes.forEach((node: any, index: any) => {
      const rawX = Number(node.homeX ?? node.x), rawY = Number(node.homeY ?? node.y), rawZ = Number(node.homeZ ?? node.z);
      const x = Number.isFinite(rawX) ? rawX : Math.cos(index * 2.3999632297) * (80 + Math.sqrt(index) * 12);
      const y = Number.isFinite(rawY) ? rawY : Math.sin(index * 2.3999632297) * (80 + Math.sqrt(index) * 12);
      const z = Number.isFinite(rawZ) ? rawZ : ((index % 17) - 8) * 6;
      const fallbackAngle = index * 2.3999632297;
      const fallbackRadius = 80 + Math.sqrt(index) * 12;
      positions.set([
        Number.isFinite(x) ? x : Math.cos(fallbackAngle) * fallbackRadius,
        Number.isFinite(y) ? y : Math.sin(fallbackAngle) * fallbackRadius,
        Number.isFinite(z) ? z : ((index % 17) - 8) * 6,
      ], index * 3);
      communityIds[index] = Number.isFinite(node.community) ? node.community : 0;
    });
    communities.forEach((group: any) => {
      hubs[group.id] = Number.isInteger(group.hub) && group.hub >= 0 && group.hub < nodes.length ? group.hub : 0;
      communityRadii[group.id] = Number.isFinite(group.radius) ? group.radius : 1;
      galaxyTypes[group.id] = group.galaxyType;
    });

    /* 全部转交所有权（transfer），结构化克隆不再复制这些 TypedArray。 */
    workerScope.postMessage({
      generation: data.generation, positions, indices, overviewCount,
      hubs, communityIds, communityRadii, galaxyTypes, parents, order, frames, ranges,
      bundlePairs, bundleWeights, layoutMs: performance.now() - started,
    }, [
      positions.buffer, indices.buffer, hubs.buffer, communityIds.buffer, communityRadii.buffer,
      galaxyTypes.buffer, parents.buffer, order.buffer, frames.buffer, ranges.buffer,
      bundlePairs.buffer, bundleWeights.buffer,
    ]);
    } catch (error: any) {
      workerScope.postMessage({ generation: data?.generation, layoutError: String(error?.stack || error?.message || error) });
    }
  }

  step();
  } catch (error: any) {
    workerScope.postMessage({ generation: data?.generation, layoutError: String(error?.stack || error?.message || error) });
  }
};