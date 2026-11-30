/* ================================================================
   graph-3d-core.ts — 3D 星系的图准备与布局求解

   与 2D（graph-layout-core.ts）的分工：
     · 2D 用 GraphTopology 做近似团划分；
     · 3D 直接吃快照里的 node.community，把每个社区渲染成一颗独立形态的星系
       （团簇 / 旋涡 / 棒旋 / 絮状 / 环状 / 椭圆，见 GALAXY_CYCLE）。

   导出的三个函数按 Worker 的调用顺序串起来：
     prepareGraph(snapshot)         → 图的索引结构（主线程用）
     createSimulation(graph)        → 树 + 定位初值 + d3-force-3d 仿真（Worker 用）
     communityRelations(...)        → 关系线索引重排：概览段在前（Worker 用）

   布局的坐标有两层含义，务必分清：
     · base（Worker 回传的 positions）是模型底座位置，在主线程里叫 graph-rest；
     · homeX/homeY/homeZ 是力的锚点（星系盘面上的螺旋点）。
     星系定位时先在“盘面局部系”里算 (x, y, z)，再用 frames 里的 3×3 旋转
     把盘面斜过去，最后平移到社区中心 group.x/y/z。
   ================================================================ */
import { forceSimulation, forceManyBody, forceLink, forceCollide, forceX, forceY, forceZ } from "d3-force-3d";

/* ----------------------------------------------------------------
   快照类型：与 backend graph 接口返回的字段一一对应。
   全部标成可选，因为历史快照（以及空图 {"nodes": [], "edges": []}）会缺字段。
   ---------------------------------------------------------------- */
export interface SnapshotNode {
  id: number | string;
  type?: string;
  label?: string;
  canonical_value?: string;
  memory_count?: number | string;
  degree?: number | string;
  weight?: number | string;
  community?: number;
  metadata?: { atom_type?: string } & Record<string, unknown>;
}

export interface SnapshotEdge {
  source: number | string;
  target: number | string;
  weight?: number | string;
  relation_type?: string;
  memory_id?: number | string;
}

export interface SnapshotMemory {
  memory_id: number | string;
  importance?: number | string;
  importance_scale?: string;
  node_ids?: Array<number | string>;
}

export interface GraphSnapshot {
  nodes: SnapshotNode[];
  edges: SnapshotEdge[];
  memories?: SnapshotMemory[];
  entries?: SnapshotMemory[];
}

/** 布局用的节点：id 已归一为 number（mapper 里用 Map 反查）。 */
export interface LayoutNode extends SnapshotNode {
  id: number;
  pulsar: number;
  size: number;
  atomType?: string;
  label?: string;
  canonical_value?: string;
}

/** 布局用的边：source/target 已换成节点下标。 */
export interface LayoutLink {
  source: number;
  target: number;
  weight: number;
}

export interface PreparedGraph {
  nodes: LayoutNode[];
  nodeIndex: Map<number, number>;
  links: LayoutLink[];
  adjacency: number[][];
  memoryNodes: Map<number, Set<number>>;
  memoryLinks: Map<number, Set<number>>;
  labelOrder: number[];
  overviewCount: number;
}

/** 交给 d3-force-3d 的节点：带 home 锚点与 hub 的 fx/fy/fz。 */
export interface SimNode {
  id: number;
  type: string;
  community: number;
  radius: number;
  x: number;
  y: number;
  z: number;
  homeX: number;
  homeY: number;
  homeZ: number;
  index?: number;
  fx?: number;
  fy?: number;
  fz?: number;
  vx?: number;
  vy?: number;
  vz?: number;
}

/** 一颗星系的几何与形态参数。 */
export interface CommunityGroup {
  id: number;
  members: number[];
  radius: number;
  x: number;
  y: number;
  z: number;
  fx?: number;
  fy?: number;
  fz?: number;
  hub: number;
  /** 形态：0=团簇 1=旋涡 2=棒旋 3=絮状 4=环状 5=椭圆 */
  galaxyType: number;
  arms: number;
  spiral: boolean;
}

export interface CommunityLink {
  source: number;
  target: number;
  weight: number;
}

export interface MemoryHierarchy {
  parents: Int32Array;
  order: Uint32Array;
  childCounts: Uint32Array;
}

export interface SimulationResult {
  simulation: any;
  nodes: SimNode[];
  iterations: number;
  communities: CommunityGroup[];
  communityLinks: CommunityLink[];
  hierarchy: MemoryHierarchy;
  /** 每颗星系的盘面旋转矩阵，9 个 float 一组（列优先：u 轴 / v 轴 / w 轴）。 */
  frames: Float32Array;
}

/* ----------------------------------------------------------------
   形态学常量
   ---------------------------------------------------------------- */

/**
 * 节点类型色板。
 * graph-ui.ts 的图例在 3D 模式下直接读 `graph3D.colors`（经 SPACE_COLORS），
 * 所以这张表是对外契约的一部分，改色必须与 2D 的 NODE_TYPE_COLORS 一起看。
 */
export const SPACE_COLORS: Record<string, string> = {
  person: "#e5bc85", topic: "#98bacd", fact: "#d9d1bd", summary: "#b5a7c1", other: "#a7b6b4",
};

const TYPE_ORDER: Record<string, number> = { person: 0, topic: 1, summary: 2, fact: 3, other: 4 };

/* 「可选父类型」的偏好序：rank 越小越优先当父。person 没有父（它是根）。 */
const PARENTS: Record<string, string[]> = {
  person: [],
  topic: ["person"],
  summary: ["topic", "person"],
  fact: ["summary", "topic", "person"],
  other: ["summary", "topic", "person"],
};

/* 每个社区最多几条旋臂（armIds 的步长就是它）。 */
const MAX_ARMS = 5;

/* 形态轮换表：按社区 id 取模轮转，让相邻星系长得不一样。 */
const GALAXY_CYCLE: any = [1, 2, 3, 4, 5, 1, 2, 3, 4, 2, 5];

/* ----------------------------------------------------------------
   prepareGraph — 把快照摊平成布局用的索引结构
   ---------------------------------------------------------------- */
export function prepareGraph(this: any, snapshot: GraphSnapshot): PreparedGraph {
  const typeSizes: Record<string, number> = { person: 3.6, topic: 1.8, summary: 1.2, fact: 0.65, other: 1 };
  const nodes: LayoutNode[] = snapshot.nodes.map((node: any) => ({
    ...node,
    id: Number(node.id),
    pulsar: 0,
    atomType: node.metadata?.atom_type,
    /* 记忆数 + 度数做对数放大，避免高频实体把画面撑爆。 */
    size: (typeSizes[node.type || ""] || typeSizes.other) *
      (1 + Math.min(0.3, Math.log1p(Number(node.memory_count || 0) + Number(node.degree || 0)) * 0.04)),
  }));
  const nodeIndex = new Map(nodes.map((node: any, index: any) => [node.id, index] as [number, number]));

  /* DSH 的图快照本身不带 community；2D 已经在 GraphTopology 里做过确定性
     社区划分。3D 必须复用同一结果，否则 undefined 社区会把旋转矩阵写成 NaN。 */
  const hasMissingCommunity = nodes.some((node: any) => !Number.isInteger(node.community) || node.community < 0);
  if (hasMissingCommunity) {
    const topology = (globalThis as any).GraphTopology?.buildTopologySeed?.(nodes, snapshot.edges);
    for (const node of nodes) {
      const current = Number(node.community);
      if (Number.isInteger(current) && current >= 0) continue;
      const assigned = Number(topology?.assignment?.[node.id]);
      node.community = Number.isInteger(assigned) && assigned >= 0 ? assigned : 0;
    }
  }

  /* 同一条 (source, target, relation_type) 去重后累加权重。 */
  const links: LayoutLink[] = [], linkIndex = new Map<string, number>();
  const adjacency: number[][] = nodes.map((): number[] => []);
  const memoryNodes = new Map<number, Set<number>>(), memoryLinks = new Map<number, Set<number>>();
  for (const edge of snapshot.edges) {
    const source = nodeIndex.get(Number(edge.source)), target = nodeIndex.get(Number(edge.target));
    if (source === undefined || target === undefined) continue;
    const key = `${source}:${target}:${edge.relation_type || "related"}`;
    let index = linkIndex.get(key);
    if (index === undefined) {
      index = links.length;
      linkIndex.set(key, index);
      links.push({ source, target, weight: 0 });
      adjacency[source].push(index);
      /* 自环只进一次邻接表，否则选中节点会被自己连线重复计入。 */
      if (source !== target) adjacency[target].push(index);
    }
    links[index].weight += Number(edge.weight ?? 1);
    const memoryId = Number(edge.memory_id);
    if (!memoryNodes.has(memoryId)) { memoryNodes.set(memoryId, new Set()); memoryLinks.set(memoryId, new Set()); }
    memoryNodes.get(memoryId)!.add(source).add(target);
    memoryLinks.get(memoryId)!.add(index);
  }

  /* 记忆 → 节点集合：entries 与 memories 都要，选中一条记忆时整簇高亮。 */
  for (const entry of [...(snapshot.entries || []), ...(snapshot.memories || [])]) {
    const memoryId = Number(entry.memory_id);
    if (!memoryNodes.has(memoryId)) memoryNodes.set(memoryId, new Set());
    for (const id of entry.node_ids || []) {
      const index = nodeIndex.get(Number(id));
      if (index !== undefined) memoryNodes.get(memoryId)!.add(index);
    }
  }

  /* 价值提示只挂在「内容节点」上：只被频繁提及的实体不该发光，
     否则最吵的那个人格/话题永远最亮。 */
  for (const memory of snapshot.memories || []) {
    const importance = Number(memory.importance || 0) / (memory.importance_scale === "display" ? 10 : 1);
    if (importance < 0.8) continue;
    const content = [...(memoryNodes.get(Number(memory.memory_id)) || [])]
      .filter((index: any) => nodes[index].type === "fact" || nodes[index].type === "summary");
    /* 一条记忆有 summary 就挂在 summary 上（它是内容的代表），否则退到第一个 fact。 */
    const index = content.find((index: any) => nodes[index].type === "summary") ?? content[0];
    if (index !== undefined) nodes[index].pulsar = Math.max(nodes[index].pulsar, Math.min(1, importance));
  }

  /* 标签名额按记忆数排，其次按权重；社区内再按 labelOrder 取前十几个。 */
  const labelOrder = nodes.map((_: any, index: any) => index).sort((a: any, b: any) =>
    Number(nodes[b].memory_count || 0) - Number(nodes[a].memory_count || 0) ||
    Number(nodes[b].weight || 0) - Number(nodes[a].weight || 0));

  return { nodes, nodeIndex, links, adjacency, memoryNodes, memoryLinks, labelOrder, overviewCount: 0 };
}

/* ----------------------------------------------------------------
   buildMemoryHierarchy — 每个节点挑一个父节点，形成记忆树

   树的用途有两个：
     1. Worker 按树的拓扑序分配旋臂与半径（父先于子定位）；
     2. 主线程的 MemoryGravity 沿树传播位移，保证子节点跟着父节点转。
   ---------------------------------------------------------------- */
export function buildMemoryHierarchy(this: any, graph: PreparedGraph, communityIds: Uint16Array | Int32Array, hubs: Uint32Array): MemoryHierarchy {
  const parents = new Int32Array(graph.nodes.length).fill(-1), roots = new Set<number>(hubs);
  for (let i = 0; i < graph.nodes.length; i++) {
    if (roots.has(i)) continue;
    const node = graph.nodes[i], community = communityIds[i];
    /* relational / preference 类的事实优先挂在“人”下面——它们是关于某人的陈述。 */
    const preferences = node.type === "fact" && (node.atomType === "relational" || node.atomType === "preference")
      ? ["person", "summary", "topic"] : (PARENTS[node.type || ""] || PARENTS.other);
    let parent = hubs[community], bestRank = Infinity, bestWeight = -Infinity;
    for (const edgeIndex of graph.adjacency[i]) {
      const link = graph.links[edgeIndex], other = link.source === i ? link.target : link.source;
      if (other === i || communityIds[other] !== community) continue;
      const rank = preferences.indexOf(graph.nodes[other].type || "");
      if (rank >= 0 && (rank < bestRank || (rank === bestRank && link.weight > bestWeight))) {
        parent = other; bestRank = rank; bestWeight = link.weight;
      }
    }
    parents[i] = parent;
  }
  /* 拓扑序：hub 先，其余按类型分层（person → topic → summary → fact），同层按下标。 */
  const order = new Uint32Array([...hubs, ...graph.nodes.map((_: any, i: any) => i).filter((i: any) => !roots.has(i)).sort((a: any, b: any) =>
    (TYPE_ORDER[graph.nodes[a].type || ""] ?? TYPE_ORDER.other) - (TYPE_ORDER[graph.nodes[b].type || ""] ?? TYPE_ORDER.other) || a - b)]);
  const childCounts = new Uint32Array(graph.nodes.length);
  for (const parent of parents) if (parent >= 0) childCounts[parent]++;
  return { parents, order, childCounts };
}

/* ----------------------------------------------------------------
   createSimulation — 系数组装 + 形态定位 + 力导向收敛

   步骤：
     ① 社区排布（社区间的力导向，决定星系中心）
     ② 每颗星系选形态与臂数
     ③ 记忆树 → 拓扑序 / 子树叶数 / 高度
     ④ 把节点铺到盘面的螺旋上（每一形一套角度/高度公式）
     ⑤ 用 d3-force-3d 只做微调（强锚定 x/y/z，不让它把旋臂揉散）
   ---------------------------------------------------------------- */
export function createSimulation(this: any, graph: PreparedGraph): SimulationResult {
  /* d3-force-3d 会原地改写 links 的 source/target；保留索引副本供关系线使用。 */
  const links = graph.links.map((link: any) => ({ ...link, source: Number(link.source), target: Number(link.target) }));
  graph = { ...graph, links };
  /* ── ① 社区分组与中心排布 ─────────────────────────────── */
  const groups = new Map<number, CommunityGroup>();
  graph.nodes.forEach((node: any, index: any) => {
    const id = node.community as number;
    if (!groups.has(id)) groups.set(id, { id, members: [], radius: 0, x: 0, y: 0, z: 0, hub: -1, galaxyType: 0, arms: 1, spiral: false });
    groups.get(id)!.members.push(index);
  });
  const communities = [...groups.values()].sort((a: any, b: any) => a.id - b.id);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  communities.forEach((group: any, index: any) => {
    group.radius = 48 + Math.sqrt(group.members.length) * 22;
    /* 黄金角球面（Fibonacci sphere）：社区中心均匀铺在一颗球壳上。 */
    const height = 2 * ((index * Math.SQRT2) % 1) - 1;
    const circle = Math.sqrt(1 - height * height), angle = index * goldenAngle;
    const distance = group.radius * 1.35 * Math.cbrt(index);
    group.x = Math.cos(angle) * circle * distance;
    group.y = Math.sin(angle) * circle * distance;
    group.z = height * distance;
    /* 主星系（id=0）钉死在原点，视角一转画面不会整体漂走。 */
    if (index === 0) Object.assign(group, { fx: 0, fy: 0, fz: 0 });
    /* 成员排序：person 优先，其次权重，最后下标。hub 就是这个社区的中心星。 */
    group.members.sort((a: any, b: any) => {
      const aStar = graph.nodes[a].type === "person" ? 1 : 0, bStar = graph.nodes[b].type === "person" ? 1 : 0;
      return bStar - aStar || Number(graph.nodes[b].weight || 0) - Number(graph.nodes[a].weight || 0) || a - b;
    });
    group.hub = group.members[0];
    /* 节点多且有真实连边的社区才配得上旋臂；零星几个点的社区退化为团簇。 */
    group.spiral = group.members.length >= 80 && group.members.some((i: any) => graph.adjacency[i].some((edgeIndex: any) => {
      const edge = graph.links[edgeIndex];
      return edge.source !== edge.target && edge.weight > 0;
    }));
    if (!group.spiral) {
      group.galaxyType = 0;
      group.arms = 1;
    } else {
      group.galaxyType = GALAXY_CYCLE[group.id % GALAXY_CYCLE.length];
      /* 臂数随规模涨：节点越多，多画一条臂才不会挤成实心盘。 */
      group.arms = group.galaxyType === 3 ? (group.members.length >= 450 ? 5 : 4)
        : group.galaxyType === 1 ? (group.members.length >= 400 ? 3 : 2)
        : group.galaxyType === 2 ? 2
        : 1;
    }
  });

  /* 社区之间的连线：把跨社区边按 (min, max) 聚成一条，作为星系间的引力桥。 */
  const communityLinkMap = new Map<string, CommunityLink>();
  for (const link of graph.links) {
    const a = graph.nodes[link.source].community as number, b = graph.nodes[link.target].community as number;
    if (a === b || link.weight === 0) continue;
    const source = Math.min(a, b), target = Math.max(a, b), key = source + ":" + target;
    if (!communityLinkMap.has(key)) communityLinkMap.set(key, { source, target, weight: 0 });
    communityLinkMap.get(key)!.weight += link.weight;
  }
  const communityLinks: any = [...communityLinkMap.values()];

  /* 只迭代 100 步且强度很小：这里要的是「别撞在一起」，不是力导向收敛。 */
  if (communities.length > 1) {
    forceSimulation(communities as any, 3).stop()
      .force("collision", forceCollide((group: CommunityGroup) => group.radius + 16).iterations(2))
      .force("links", forceLink(communityLinks)
        .id((group: CommunityGroup) => group.id)
        .distance((link: any) => link.source.radius + link.target.radius + 28 + 200 / (1 + Math.sqrt(link.weight)))
        .strength((link: any) => Math.min(0.45, 0.1 + Math.log1p(link.weight) * 0.045)))
      .force("x", forceX().strength(0.022))
      .force("y", forceY().strength(0.022))
      .force("z", forceZ().strength(0.022))
      .tick(100);
  }

  /* ── ③ 记忆树 ─────────────────────────────────────────── */
  const communityIds = new Uint16Array(graph.nodes.map((node: any) => node.community as number));
  const hubs = new Uint32Array(communities.map((group: any) => group.hub));
  const hierarchy = buildMemoryHierarchy(graph, communityIds, hubs);
  const { parents, order, childCounts } = hierarchy;

  /* 自底向上累计：子树叶数（决定弧长占比）与树高（决定径向分层）。 */
  const leafCounts = new Uint32Array(graph.nodes.length), heights = new Uint8Array(graph.nodes.length);
  for (let index = order.length - 1; index >= 0; index--) {
    const i = order[index], parent = parents[i];
    if (!childCounts[i]) leafCounts[i] = 1;
    if (parent >= 0) { leafCounts[parent] += leafCounts[i]; heights[parent] = Math.max(heights[parent], heights[i] + 1); }
  }

  /* 旋臂分配：同一父下的兄弟按序轮流分到不同臂上。 */
  const armIds = new Int8Array(graph.nodes.length).fill(-1), childRanks = new Uint32Array(graph.nodes.length);
  const armLeaves = new Uint32Array(communities.length * MAX_ARMS), armCursor = new Uint32Array(communities.length * MAX_ARMS);
  for (const i of order) {
    const parent = parents[i], group = communities[communityIds[i]];
    if (parent < 0) continue;
    armIds[i] = armIds[parent] >= 0 ? armIds[parent] : childCounts[parent] > 1
      ? childRanks[parent]++ % group.arms : childCounts[i] ? -1 : 0;
    if (!childCounts[i]) armLeaves[group.id * MAX_ARMS + armIds[i]]++;
  }

  /* ── 盘面朝向 ─────────────────────────────────────────── */
  /* frames 每社区 9 个数，是列优先的旋转矩阵：
       col0 = u（盘面 x 轴）col1 = v（盘面 y 轴）col2 = w（盘面法线 / 自转轴） */
  const frames = new Float32Array(communities.length * 9);
  for (const group of communities) {
    const yaw = group.id * goldenAngle + 0.35;
    /* 主星系固定 3/4 侧视（0.52 rad），其余按黄金比散开倾角，避免全都正对镜头。 */
    const tilt = group.id === 0 ? 0.52 : 0.36 + ((group.id * 0.61803398875) % 1) * 1.04;
    const c = Math.cos(yaw), s = Math.sin(yaw), ct = Math.cos(tilt), st = Math.sin(tilt);
    frames.set([c, s, 0, -s * ct, c * ct, st, s * st, -c * st, ct], group.id * 9);
  }

  /* ── ④ 铺盘面 ─────────────────────────────────────────── */
  const nodes: SimNode[] = new Array(graph.nodes.length);
  const low = new Float64Array(graph.nodes.length), cursor = new Uint32Array(graph.nodes.length);
  const radial = new Float64Array(graph.nodes.length);
  for (const index of order) {
    const raw = graph.nodes[index], group = communities[communityIds[index]], hub = group.hub, parent = parents[index];
    const arm = armIds[index], armIndex = group.id * MAX_ARMS + arm;
    /* total 是这条臂上的叶数；没有臂（内部节点）时用整个 hub 的叶数。 */
    const total = Math.max(1, arm >= 0 ? armLeaves[armIndex] : leafCounts[hub]);

    /* low 是节点在弧长上的起点，按兄弟顺序累加，兄弟之间不重叠。 */
    if (parent >= 0 && arm >= 0) {
      if (armIds[parent] < 0) { low[index] = armCursor[armIndex] / total; armCursor[armIndex] += leafCounts[index]; }
      else { low[index] = low[parent] + cursor[parent] / total; cursor[parent] += leafCounts[index]; }
    }
    const fraction = Math.min(1, Math.max(0, low[index] + leafCounts[index] * 0.5 / total));
    const firstLeaf = Math.min(1, Math.max(0, low[index] + 0.5 / total));
    const gType = group.galaxyType;

    /* 各形态的径向曲线：半径 = radius * radialCurve(弧长占比)。
       棒旋/旋涡/絮状走幂律 → 越外越稀；环状先压平再靠 sin 抬起来做出环；椭圆近似 r^0.78。 */
    const radialCurve = (f: number): number => {
      if (gType === 0) return 0.22 + 0.64 * Math.sqrt(f);
      if (gType === 4) return 0.12 + 0.78 * (0.28 * f + 0.72 * Math.sin(f * Math.PI * 0.5) ** 0.68);
      if (gType === 5) return 0.08 + 0.80 * Math.pow(f, 0.78);
      return 0.10 + 0.80 * Math.pow(f, 0.56);
    };
    const endRadius = group.radius * radialCurve(firstLeaf);
    /* 内部节点按树高均分到自己那圈的半径，保证父子间距不会塌成一点。 */
    radial[index] = parent < 0 ? 0 : childCounts[index]
      ? radial[parent] + (endRadius - radial[parent]) / (heights[index] + 1)
      : group.radius * radialCurve(fraction);
    const r = Number.isFinite(radial[index]) && Number.isFinite(group.radius) && group.radius > 0
      ? Math.max(0, radial[index] / group.radius) : 0;

    /* 三个伪随机交替相加 → 近似正态，用来做垂直厚度与角向抖动（确定的，可复现）。 */
    const u1 = ((index * 0.61803398875) % 1) * 2 - 1;
    const u2 = ((index * 0.41421356237 + 0.37) % 1) * 2 - 1;
    const u3 = ((index * 0.73205080757 + 0.71) % 1) * 2 - 1;
    const bellZ = (u1 + u2 + u3) / 3;
    const v1 = ((index * 0.30901699437 + 0.13) % 1) * 2 - 1;
    const v2 = ((index * 0.86602540378 + 0.53) % 1) * 2 - 1;
    const v3 = ((index * 0.22474487139 + 0.89) % 1) * 2 - 1;
    const bellAngle = (v1 + v2 + v3) / 3;

    let angle: number, height: number;
    if (gType === 0) {
      /* 团簇：绕满一圈 + 黄金角偏置，高度均匀铺满球面。 */
      angle = fraction * Math.PI * 2 + index * goldenAngle * 0.3;
      height = 1 - 2 * ((index * Math.SQRT2) % 1);
    } else if (gType === 2) {
      /* 棒旋：内侧 0.30 半径内是几乎直的棒（对数只走 0.35），出了棒才甩成拖尾旋臂。 */
      const barWind = r < 0.30 ? 0.35 * (r / 0.30) ** 2 : 0.35 + 3.4 * Math.log(1 + 4.0 * (r - 0.30));
      const barScatter = r < 0.30 ? 0.14 + 0.12 * (1 - r / 0.30) : 0.20 + 0.32 * (r - 0.30);
      angle = Math.max(0, arm) * Math.PI - barWind + bellAngle * barScatter;
      /* exp(-r²·11) 是核球高斯，后面那项是薄盘的常数厚度。 */
      height = bellZ * (0.42 * Math.exp(-r * r * 11) + 0.035 * (1 - 0.25 * r));
    } else if (gType === 3) {
      /* 絮状：对数螺旋系数更大（绕得更紧），角向散布也更大 → 绒絮状。 */
      angle = Math.max(0, arm) * Math.PI * 2 / group.arms - 4.2 * Math.log(1 + 4.6 * r) + bellAngle * (0.30 + 0.42 * r);
      height = bellZ * (0.36 * Math.exp(-r * r * 12) + 0.040 * (1 - 0.2 * r));
    } else if (gType === 4) {
      /* 环状/透镜：核球极扁 + 一圈薄环，抖动量小所以环是实心亮圈。 */
      angle = fraction * Math.PI * 2 + index * goldenAngle * 0.15 + bellAngle * 0.35;
      height = bellZ * (0.46 * Math.exp(-r * r * 15) + 0.028);
    } else if (gType === 5) {
      /* 椭圆：没有臂，纯 3D 椭球分布，厚度几乎不随半径变。 */
      angle = fraction * Math.PI * 2 + index * goldenAngle * 0.5;
      height = bellZ * (0.58 + 0.16 * (1 - r));
    } else {
      /* 大设计旋涡（默认）：拖尾对数螺旋 + 紧凑核球 + 薄盘。 */
      angle = Math.max(0, arm) * Math.PI * 2 / group.arms - 3.2 * Math.log(1 + 4.4 * r) + bellAngle * (0.24 + 0.32 * r);
      height = bellZ * (0.40 * Math.exp(-r * r * 12) + 0.036 * (1 - 0.25 * r));
    }

    /* 团簇在球面上直接摆，盘类星系要把 z 投影到平面上（1/hypot(1,h)）。 */
    const planar = gType === 0 ? Math.sqrt(1 - height * height) : 1 / Math.hypot(1, height);
    /* 椭圆稍微拉长一点，看起来更像侧视的椭圆星系而不是圆球。 */
    const ex = gType === 5 ? 1.12 : 1, ey = gType === 5 ? 0.88 : 1;
    const safeRadius = Number.isFinite(radial[index]) ? radial[index] : 0;
    const x = Math.cos(angle) * planar * safeRadius * ex, y = Math.sin(angle) * planar * safeRadius * ey;
    const z = (gType === 0 ? height : height * planar) * safeRadius, frame = group.id * 9;
    /* 盘面局部坐标 → 世界坐标：先乘旋转矩阵，再加社区中心。 */
    const homeX = Number.isFinite(group.x + frames[frame] * x + frames[frame + 3] * y + frames[frame + 6] * z)
      ? group.x + frames[frame] * x + frames[frame + 3] * y + frames[frame + 6] * z : 0;
    const homeY = Number.isFinite(group.y + frames[frame + 1] * x + frames[frame + 4] * y + frames[frame + 7] * z)
      ? group.y + frames[frame + 1] * x + frames[frame + 4] * y + frames[frame + 7] * z : 0;
    const homeZ = Number.isFinite(group.z + frames[frame + 2] * x + frames[frame + 5] * y + frames[frame + 8] * z)
      ? group.z + frames[frame + 2] * x + frames[frame + 5] * y + frames[frame + 8] * z : 0;
    nodes[index] = {
      id: raw.id, type: raw.type || "other", community: group.id, radius: raw.size * 1.5,
      x: homeX, y: homeY, z: homeZ, homeX, homeY, homeZ,
    };
    /* hub 钉死（fx/fy/fz），否则整颗星系会被斥力推着走。 */
    if (parent < 0) Object.assign(nodes[index], { fx: homeX, fy: homeY, fz: homeZ });
  }

  /* ── ⑤ 微调仿真 ───────────────────────────────────────── */
  /* 力全部调得很轻：锚定强度 0.55 远大于斥力，结果就是 home 附近的一次轻微松弛。
     节点越多迭代越少（150 → 60），大图不至于卡住 Worker。 */
  const iterations = Math.max(60, 150 - Math.floor(nodes.length / 30));
  const simulation = forceSimulation(nodes as any, 3).stop()
    .alphaDecay(1 - Math.pow(0.001, 1 / iterations))
    .force("charge", forceManyBody().strength(-6).theta(1.1).distanceMax(80))
    .force("links", forceLink(links)
      .distance(38)
      .strength((link: any) => {
        /* 同一社区内：权重越高越紧，但按度数稀释（度数高说明本来就连得多）。
           跨社区只留一丝引力，防止两团被拉到一起。 */
        const sourceIndex = Number(link.source?.index ?? link.source);
        const targetIndex = Number(link.target?.index ?? link.target);
        const sourceDegree = graph.adjacency[sourceIndex]?.length || 0;
        const targetDegree = graph.adjacency[targetIndex]?.length || 0;
        const degree = Math.max(1, Math.min(sourceDegree, targetDegree));
        return link.source.community === link.target.community ? Math.min(0.035, 0.025 * Math.sqrt(link.weight) / degree)
          : 0.0002 * Math.min(1, link.weight);
      }))
    .force("collision", forceCollide((node: SimNode) => node.radius + 2))
    .force("x", forceX((node: SimNode) => node.homeX).strength(0.55))
    .force("y", forceY((node: SimNode) => node.homeY).strength(0.55))
    .force("z", forceZ((node: SimNode) => node.homeZ).strength(0.55));

  return { simulation, nodes, iterations, communities, communityLinks, hierarchy, frames };
}

/* ----------------------------------------------------------------
   communityRelations — 关系线的绘制顺序

   返回的 indices 是重排后的 (source, target) 对，概览段排在最前面：
   主线程画边时只 drawRange 前 overviewCount 条就能出「概览」画面，
   而不必重新上传整个索引缓冲。

   预算策略：
     · 社区内边：每社区按 sqrt(规模)*5 给配额（12..120），并要求两端度数 < 4
       —— 概览里只要有代表性的骨架，别把所有密集边都画出来；
     · 跨社区边：剩下全部。
   ---------------------------------------------------------------- */
export function communityRelations(this: any, graph: PreparedGraph, nodes: SimNode[], communityCount: number, parents: Int32Array) {
  const local: number[][] = Array.from({ length: communityCount }, (): number[] => []), remaining: number[] = [];
  const degree = new Uint8Array(nodes.length), sizes = new Uint32Array(communityCount);
  for (const node of nodes) sizes[node.community]++;
  const budgets = Uint8Array.from(sizes, (size: any) => Math.min(120, Math.max(12, Math.floor(Math.sqrt(size) * 5))));
  /* 树边（父子关系线）优先：它们是记忆结构的骨架，比普通边更该出现在概览里。 */
  const sourceIndex = (link: LayoutLink): number => Number((link.source as any)?.index ?? link.source);
  const targetIndex = (link: LayoutLink): number => Number((link.target as any)?.index ?? link.target);
  const tree = (link: LayoutLink) => parents[sourceIndex(link)] === targetIndex(link) || parents[targetIndex(link)] === sourceIndex(link);
  const ranked = graph.links.map((_: any, index: any) => index).sort((a: any, b: any) =>
    Number(tree(graph.links[b])) - Number(tree(graph.links[a])) || graph.links[b].weight - graph.links[a].weight || a - b);
  for (const index of ranked) {
    const link = graph.links[index];
    const sourceId = sourceIndex(link), targetId = targetIndex(link);
    const source = nodes[sourceId]?.community, target = nodes[targetId]?.community;
    if (source === undefined || target === undefined) continue;
    if (source === target && link.source !== link.target && link.weight > 0 &&
        local[source].length < budgets[source] && degree[link.source] < 4 && degree[link.target] < 4) {
      local[source].push(index);
      degree[link.source]++; degree[link.target]++;
    } else remaining.push(index);
  }
  const overview = local.flat(), ranges = new Uint32Array(communityCount * 2);
  let start = 0;
  local.forEach((indices: any, community: any) => { ranges.set([start, indices.length], community * 2); start += indices.length; });

  const indices = new Uint32Array(graph.links.length * 2);
  overview.concat(remaining).forEach((index: any, position: any) => {
    const link = graph.links[index];
    indices[position * 2] = sourceIndex(link);
    indices[position * 2 + 1] = targetIndex(link);
  });
  return { indices, overviewCount: overview.length, ranges };
}
