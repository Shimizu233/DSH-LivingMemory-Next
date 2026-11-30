/* ================================================================
   graph-3d-gravity.ts — 星系内的引力扰动（MemoryGravity）

   为什么需要它：Worker 只算一次布局，位置是死的。如果每帧只做整体自转，
   画面会像一张贴图在转。这里给每个节点一个「绕父节点的椭圆轨道」，
   位移沿记忆树逐级累加，于是：

     · 叶子小幅度互相绕 → 星点有细微呼吸感；
     · 内部节点带动整枝一起飘 → 旋臂会像真的星系那样扭一点；
     · held（选中的 / hover 的）及其祖先被钉住 → 用户点开的东西不会自己跑掉。

   关键设计：所有运动都在「盘面局部系」里算，再由主线程用 frames 里的
   旋转矩阵转回世界坐标；社区整体自转角 angles 由主线程写进 DataTexture，
   让星尘着色器和节点用同一个相位转，两者不会脱节。

   单位约定：
     · advance(seconds, positions) 的 seconds 会被累积，按固定 STEP 积分，
       不足一步的余数留到下一帧 —— 帧率变化不会改变物理轨迹。
     · 位移量是社区半径的千分之几：视觉上是「抖动」，不是「重新布局」。
   ================================================================ */
import type { LayoutNode, SimulationResult } from "./graph-3d-core.js";

/* 父节点的“质量”：越重，子节点绕得越快（接近开普勒）。 */
const MASSES: Record<string, number> = { person: 70, topic: 25, summary: 10 };

/* 积分步长（1/120 秒）。与帧率解耦，60fps / 120fps 下轨迹一致。 */
const STEP = 1 / 120;

/** Worker 回传的布局载荷，字段名与 graph-3d-worker.ts 的 postMessage 对齐。 */
export interface LayoutPayload {
  positions: Float32Array;
  hubs: Uint32Array;
  communityIds: Uint16Array;
  communityRadii: Float32Array;
  frames: Float32Array;
  parents: Int32Array;
  order: Uint32Array;
  galaxyTypes?: Uint8Array;
  ranges?: Uint32Array;
  overviewCount?: number;
  layoutMs?: number;
}

/** MemoryGravity 只需要节点的 type 与 metadata.atom_type。 */
export interface GravityGraph {
  nodes: Array<Pick<LayoutNode, "type"> & { metadata?: { atom_type?: string } }>;
}

export class MemoryGravity {
  /** 布局底座位置（Worker 回传，世界的“静止形状”）。 */
  base: Float32Array;
  hubs: Uint32Array;
  communityIds: Uint16Array;
  communityRadii: Float32Array;
  frames: Float32Array;
  parents: Int32Array;
  order: Uint32Array;

  /* 局部系里的偏移 / 静止偏移 / 速度 / 加速度，都要 ×3 存 xyz。 */
  offsets: Float64Array;
  rest: Float64Array;
  displacements: Float64Array;
  velocities: Float64Array;
  accelerations: Float64Array;
  mu: Float64Array;
  softeningSquared: Float64Array;

  /* held[i]=1 表示这个节点被钉住（用户正在看它或其祖先）。 */
  held: Uint8Array;
  /** 被钉住的社区：整颗星系停转。 */
  heldCommunities: Uint8Array;

  /* 每个社区的自转累加器与相位。主线程读取 angles 写进 uPhase 贴图。 */
  ticks: Float64Array;
  angles: Float64Array;
  cosines: Float64Array;
  sines: Float64Array;

  /** 所有 hub 的质心，主线程拿它当相机包围球中心。 */
  center: Float64Array;
  /** 未被钉住、仍在运动的节点数；为 0 时主线程可以完全跳过物理。 */
  movingCount: number;

  private _remainder: any = 0;

  constructor(graph: GravityGraph, layout: LayoutPayload) {
    const count = graph.nodes.length;
    this.base = layout.positions;
    this.hubs = layout.hubs;
    this.communityIds = layout.communityIds;
    this.communityRadii = layout.communityRadii;
    this.frames = layout.frames;
    this.parents = layout.parents;
    this.order = layout.order;

    this.offsets = new Float64Array(count * 3);
    this.rest = new Float64Array(count * 3);
    this.displacements = new Float64Array(count * 3);
    this.velocities = new Float64Array(count * 3);
    this.accelerations = new Float64Array(count * 3);
    this.mu = new Float64Array(count);
    this.softeningSquared = new Float64Array(count);

    this.held = new Uint8Array(count);
    this.heldCommunities = new Uint8Array(this.hubs.length);
    this.ticks = new Float64Array(this.hubs.length);
    this.angles = new Float64Array(this.hubs.length);
    this.cosines = new Float64Array(this.hubs.length).fill(1);
    this.sines = new Float64Array(this.hubs.length);

    this.center = new Float64Array(3);
    this._remainder = 0;
    this.movingCount = count - this.hubs.length;

    const roots = new Set<number>(Array.from(this.hubs)), depths = new Uint8Array(count);

    /* hub 的质心：用每个节点所属 hub 的位置求平均，比包围盒中心更稳。 */
    let centerCount = 0;
    for (let i = 0; i < count; i++) {
      const hub = this.hubs[this.communityIds[i]];
      if (!Number.isInteger(hub) || hub < 0 || hub >= count) continue;
      const x = this.base[hub * 3], y = this.base[hub * 3 + 1], z = this.base[hub * 3 + 2];
      if (![x, y, z].every(Number.isFinite)) continue;
      this.center[0] += x; this.center[1] += y; this.center[2] += z;
      centerCount++;
    }
    if (centerCount) for (let axis = 0; axis < 3; axis++) this.center[axis] /= centerCount;
    else this.center.fill(0);

    for (const i of this.order) {
      const parent = this.parents[i];
      if (parent < 0) continue;
      depths[i] = depths[parent] + 1;
      const community = this.communityIds[i], extent = this.communityRadii[community], frame = community * 9;

      /* 轨道半径随树深衰减：越深的枝越贴着自己的父节点晃。
         软化长度取 0.6r，避免离心时加速度爆炸。 */
      const radius = extent * 0.009 / (1 + depths[i] * 0.2), softened = radius * 0.6;
      const mass = roots.has(parent) ? 120 : (MASSES[graph.nodes[parent].type!] || 10);
      this.softeningSquared[i] = softened * softened;
      /* 由“周期 45 秒 + 软化势”反推引力参数 μ。 */
      this.mu[i] = (2 * Math.PI / 45) ** 2 * (radius * radius + softened * softened) ** 1.5 * mass / 120;

      /* 用能量守恒给出远心点速度，让轨道稳定在一圈椭圆上而不是螺旋掉进父节点。 */
      const periapsis = radius * 0.7;
      const apoDistance = Math.hypot(radius, softened), periDistance = Math.hypot(periapsis, softened);
      const speed = Math.sqrt(2 * this.mu[i] * periapsis * periapsis /
        (apoDistance * periDistance * (apoDistance + periDistance)));

      /* 初相位用黄金角散开，否则所有节点会同步摆动成“呼吸的整团”。 */
      const phase = i * 2.3999632297, cosine = Math.cos(phase), sine = Math.sin(phase);
      const attraction = -this.mu[i] / (apoDistance * apoDistance * apoDistance);

      for (let axis = 0; axis < 3; axis++) {
        /* 在盘面系里取径向/切向：径向 = u·cos + v·sin，切向与之正交。 */
        const radial = this.frames[frame + axis] * cosine + this.frames[frame + 3 + axis] * sine;
        const tangent = -this.frames[frame + axis] * sine + this.frames[frame + 3 + axis] * cosine;
        this.rest[i * 3 + axis] = this.offsets[i * 3 + axis] = radial * radius;
        this.velocities[i * 3 + axis] = tangent * speed;
        this.accelerations[i * 3 + axis] = radial * radius * attraction;
      }
    }
  }

  /**
   * 标记哪些节点（及其祖先链、所在社区）要被钉住。
   * 传 -1 表示没有 hover，会被忽略。
   */
  setHeld(indices: ArrayLike<number>): void {
    this.held.fill(0);
    this.heldCommunities.fill(0);
    this.movingCount = this.parents.length - this.hubs.length;
    /* ArrayLike 不走 for..of（数字字面量数组与 TypedArray 都能按下标取）。 */
    for (let cursor = 0; cursor < indices.length; cursor++) {
      let index = indices[cursor];
      /* 整颗星系停转：只钉节点不钉社区的话，其它节点还在转，被钉的那个会显得在“逆着转”。 */
      if (index >= 0) this.heldCommunities[this.communityIds[index]] = 1;
      /* 沿父链一路钉到底：父节点动了子节点的位移基准也就动了，视觉上等于没钉住。 */
      while (index >= 0 && !this.held[index]) {
        this.held[index] = 1;
        if (this.parents[index] >= 0) this.movingCount--;
        index = this.parents[index];
      }
    }
  }

  /**
   * 推进 seconds 秒，把结果写进 positions（世界坐标 BufferAttribute 数组）。
   * 不足一个 STEP 的余数累积到下一帧。
   */
  advance(seconds: number, positions: Float32Array): void {
    this._remainder += seconds;
    const steps = Math.floor(this._remainder / STEP);
    this._remainder -= steps * STEP;

    /* 社区自转相位：半径越大转得越慢（外圈线速度近似恒定）。 */
    for (let community = 0; community < this.hubs.length; community++) {
      if (!this.heldCommunities[community]) this.ticks[community] += steps;
      const speed = 0.013 + 0.002 / (1 + this.communityRadii[community] / 300);
      const angle = this.angles[community] = this.ticks[community] * STEP * speed;
      this.cosines[community] = Math.cos(angle);
      this.sines[community] = Math.sin(angle);
    }

    /* 位置 Verlet 积分：先推进半步速度，再用新加速度补剩下半步。 */
    for (let step = 0; step < steps; step++) {
      for (let index = this.hubs.length; index < this.order.length; index++) {
        const i = this.order[index], offset = i * 3;
        if (this.held[i]) continue;
        for (let axis = 0; axis < 3; axis++) this.offsets[offset + axis] +=
          this.velocities[offset + axis] * STEP + this.accelerations[offset + axis] * STEP * STEP * 0.5;
        const x = this.offsets[offset], y = this.offsets[offset + 1], z = this.offsets[offset + 2];
        const squared = x * x + y * y + z * z + this.softeningSquared[i];
        const attraction = -this.mu[i] / (squared * Math.sqrt(squared));
        for (let axis = 0; axis < 3; axis++) {
          const acceleration = this.offsets[offset + axis] * attraction;
          this.velocities[offset + axis] += (this.accelerations[offset + axis] + acceleration) * STEP * 0.5;
          this.accelerations[offset + axis] = acceleration;
        }
      }
    }

    /* ── 合成世界坐标 ─────────────────────────────────────
       每个节点 = 社区中心 + R(angle) · (盘面局部位置)
       局部位置 = (base - base[hub]) + 累积位移
       累积位移 = 父节点的累积位移 + 自己相对父节点的偏移变化

       注意 held 的处理顺序：父节点被钉住时它自己不受影响，但位移基准
       仍然是 parent 的，所以必须先把父节点的 displacements 写好再算子节点
       （order 是拓扑序，天然保证这点），否则会读到上一帧的陈旧值。 */
    for (const i of this.order) {
      const parent = this.parents[i], offset = i * 3;
      if (parent < 0) {
        /* hub：直接用底座位置，不参与社区旋转（它就是旋转中心）。 */
        positions[offset] = this.base[offset];
        positions[offset + 1] = this.base[offset + 1];
        positions[offset + 2] = this.base[offset + 2];
        this.displacements[offset] = this.displacements[offset + 1] = this.displacements[offset + 2] = 0;
        continue;
      }
      const community = this.communityIds[i], center = this.hubs[community] * 3, frame = community * 9;
      /* 位移沿树累加：held 节点也照算 displacements，只是自己不再推进物理，
         这样它的子节点依然能用正确的基准继续动。 */
      for (let axis = 0; axis < 3; axis++) this.displacements[offset + axis] =
        this.displacements[parent * 3 + axis] + this.offsets[offset + axis] - this.rest[offset + axis];
      if (this.held[i]) continue;
      const x = this.base[offset] - this.base[center] + this.displacements[offset];
      const y = this.base[offset + 1] - this.base[center + 1] + this.displacements[offset + 1];
      const z = this.base[offset + 2] - this.base[center + 2] + this.displacements[offset + 2];
      /* 绕社区自转轴（frames 的第三列 = 法线）做 Rodrigues 旋转。 */
      const ax = this.frames[frame + 6], ay = this.frames[frame + 7], az = this.frames[frame + 8];
      const dot = ax * x + ay * y + az * z, cosine = this.cosines[community], sine = this.sines[community];
      positions[offset] = this.base[center] + x * cosine + (ay * z - az * y) * sine + ax * dot * (1 - cosine);
      positions[offset + 1] = this.base[center + 1] + y * cosine + (az * x - ax * z) * sine + ay * dot * (1 - cosine);
      positions[offset + 2] = this.base[center + 2] + z * cosine + (ax * y - ay * x) * sine + az * dot * (1 - cosine);
    }
  }
}

/** 供 Worker 载荷类型复用。 */
export type { SimulationResult };
