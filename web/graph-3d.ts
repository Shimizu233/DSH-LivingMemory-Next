/* ================================================================
   graph-3d.ts — 3D 深空星系视图

   ┌─ 渲染分层（由内到外，全部挂在 scene 下）─────────────────────┐
   │ graphGroup                                      图本身      │
   │   ├ points        节点星点（自定义着色器：核心/辉光/脉冲星）   │
   │   ├ edges         社区内关系线（概览段 drawRange）           │
   │   ├ focusEdges    选中/hover 的高亮关系线                    │
   │   ├ galaxyDust    星系尘埃（核球、旋臂、星云雾）             │
   │   ├ communityLines 星系间弧线                                │
   │   └ tidalStreams  潮汐星流（沿岸的星尘）                     │
   │ dust            远景星空 + 星云条（跟图一起缩放）            │
   │ labelLayer      DOM 标签层（HUD）                            │
   └──────────────────────────────────────────────────────────┘

   与旧版（单色球面 + 环形排布）相比，这一版移植了上游 2.15.1 的：
     · 六种星系形态（团簇/旋涡/棒旋/絮状/环状/椭圆）；
     · 星系尘埃、核球、潮汐星流、星系间弧线；
     · 随距离淡出的节点着色器与脉冲星信标；
     · 按相机距离自动切社区的“关系层级”（_updateRelationLevel）；
     · 带点与角色的 HUD 标签（is-hub / is-focus）。

   ── 保留的既有契约（graph-ui.ts / 测试 / 其它模块依赖）─────────
     · 默认导出 class Graph3D；constructor 无参，init(container, callbacks)
     · 实例属性 .colors（图例取色）、.motionEnabled、.showAllRelations
     · loadData(payload, {onLayoutDone}) / selectNode / selectMemory
     · resetView / setShowAllRelations / setMotionEnabled / setActive
     · getDiagnostics()（运维面板与诊断脚本读它）
     · callbacks: onNodeClick / onBackgroundClick / onError
     · window.t 取文案；尊重 prefers-reduced-motion；离页与 document.hidden
       时停帧；destroy() 释放 worker / geometry / material / WebGL 上下文
   ================================================================ */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { prepareGraph, SPACE_COLORS } from "./graph-3d-core.js";
import { MemoryGravity } from "./graph-3d-gravity.js";
import type { GraphSnapshot, LayoutNode, PreparedGraph } from "./graph-3d-core.js";
import type { LayoutPayload } from "./graph-3d-gravity.js";

/* ---- 内部类型 ------------------------------------------------ */

/** 页面传入的数据包：只有 snapshot 是必需的。 */
export interface GraphPayload {
  snapshot: GraphSnapshot;
  [key: string]: unknown;
}

/** graph-ui.ts 传进来的回调。参数保持 any，避免把 three 的类型泄漏到 UI 层。 */
export interface Graph3DCallbacks {
  onNodeClick?(id: number): void;
  onBackgroundClick?(): void;
  onError?(message: string): void;
}

export interface Graph3DLoadOptions {
  onLayoutDone?(): void;
}

type Selection = { type: "node"; id: number } | { type: "memory"; id: number } | null;

interface LabelEntry {
  index: number;
  element: HTMLSpanElement;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Flight {
  fromPosition: THREE.Vector3;
  fromTarget: THREE.Vector3;
  position: THREE.Vector3;
  target: THREE.Vector3;
  fromFocus: number;
  focus: number;
  fromOffset: { x: number; y: number };
  offset: { x: number; y: number };
  started: number;
  duration: number;
}

interface ViewOffset {
  x: number;
  y: number;
}

/** Worker 回传的完整布局消息。 */
interface LayoutMessage extends LayoutPayload {
  generation: number;
  positions: Float32Array;
  indices: Uint32Array;
  overviewCount: number;
  hubs: Uint32Array;
  communityIds: Uint16Array;
  communityRadii: Float32Array;
  galaxyTypes: Uint8Array;
  parents: Int32Array;
  order: Uint32Array;
  frames: Float32Array;
  ranges: Uint32Array;
  bundlePairs: Uint16Array;
  bundleWeights: Float32Array;
  layoutMs: number;
}

interface ListenerEntry {
  target: EventTarget;
  name: string;
  callback: EventListener;
}

/* Worker 源码由构建期 esbuild define 注入（见 tools/build-dashboard.mjs）。 */
declare const __GRAPH_3D_WORKER_SOURCE__: string;

/* ---- 远景星空参数 -------------------------------------------- */
/* 星空用固定数量的点铺在一颗大球壳上；星云条更近、更大、更暗。
   两者都是「背景」，随图的半径整体缩放（见 _updateHomeFrame）。 */
const STAR_COUNT = 1600;
const WISP_COUNT = 420;

export default class Graph3D {
  /* ── 对外可见状态（其它模块会读）─────────────────────────── */
  colors: Record<string, string> = SPACE_COLORS;
  selection: Selection = null;
  showAllRelations: any = false;
  motionEnabled: any = true;

  /* ── 容器与回调 ─────────────────────────────────────────── */
  container?: HTMLElement;
  callbacks: Graph3DCallbacks = {};

  /* ── three 核心 ─────────────────────────────────────────── */
  scene!: THREE.Scene;
  camera!: THREE.PerspectiveCamera;
  renderer!: THREE.WebGLRenderer;
  canvas!: HTMLCanvasElement;
  controls!: OrbitControls;
  graphGroup!: THREE.Group;
  labelLayer!: HTMLDivElement;

  /* ── 图对象 ─────────────────────────────────────────────── */
  points!: THREE.Points;
  edges!: THREE.LineSegments;
  focusEdges!: THREE.LineSegments;
  galaxyDust: THREE.Points | null = null;
  communityLines: THREE.LineSegments | null = null;
  tidalStreams: THREE.Points | null = null;
  dust!: THREE.Points;

  /* ── 缓冲与 uniform ─────────────────────────────────────── */
  positions!: THREE.BufferAttribute;
  uniforms: Record<string, { value: any }> = {};

  /* ── 运行时状态 ─────────────────────────────────────────── */
  graph?: PreparedGraph;
  width: any = 1;
  height: any = 1;

  /* ── 私有状态（下划线开头，但仍是公开字段以便诊断）────────── */
  _active: any = true;
  _frame: number | null = null;
  _hoverFrame: number | null = null;
  _motionTimer: ReturnType<typeof setTimeout> | null = null;
  _lastMotionStamp: number | null = null;
  _gravity: MemoryGravity | null = null;
  _relationCommunity: any = -1;
  _communityRanges: Uint32Array | null = null;
  _galaxyPhases: THREE.DataTexture | null = null;
  _pulseClock: any = 0;
  _viewOffset: ViewOffset = { x: 0, y: 0 };
  _flight: Flight | null = null;
  _generation: any = 0;
  _listeners: ListenerEntry[] = [];
  _pointers: any = new Set<number>();
  _ready: any = false;
  _hover: any = -1;
  _scratch: THREE.Vector3 = new THREE.Vector3();

  _resizeObserver?: ResizeObserver;
  _workerUrl?: string;
  worker?: Worker;
  _payload?: GraphPayload;
  _onLayoutDone?: () => void;
  _labels: LabelEntry[] = [];
  _focusNodeIndices: number[] = [];
  _highlightNodes: Set<number> = new Set();
  _savedCamera: { position: THREE.Vector3; target: THREE.Vector3; offset: ViewOffset } | null = null;
  _center?: THREE.Vector3;
  _radius?: number;
  _overviewDistance?: number;
  _homePosition?: THREE.Vector3;
  _layoutMs: any = 0;
  _pointerStart?: { x: number; y: number };
  _gestureMoved: any = false;
  _bundleCount: any = 0;

  constructor() {
    this._schedule = this._schedule.bind(this);
    this._render = this._render.bind(this);
  }

  /* ================================================================
     初始化
     ================================================================ */
  init(container: HTMLElement, callbacks: Graph3DCallbacks = {}): void {
    this.container = container;
    this.callbacks = callbacks;
    /* 减少动态效果：用户要求 system 级关动画时，默认不跑物理与自转。 */
    this.motionEnabled = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(48, 1, 0.1, 12000);
    this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: "high-performance" });
    /* 上限 1.5：高 DPR 屏上再高只是烧 GPU，星点本来就很细。 */
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.canvas = this.renderer.domElement;
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute("aria-label", window.t("graph.view3d"));
    this.container.appendChild(this.canvas);

    this.labelLayer = document.createElement("div");
    this.labelLayer.className = "space-labels";
    this.labelLayer.setAttribute("aria-hidden", "true");
    this.container.appendChild(this.labelLayer);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.minDistance = 20;
    this.controls.maxDistance = 8000;
    this.controls.addEventListener("change", this._schedule);
    /* 用户一开始拖拽就打断飞行，但要先把视角偏移（右侧面板让位）补回来。 */
    this._onControlStart = () => {
      if (this._flight && this.selection) {
        this.controls.target.copy(this._selectionCenter());
        const offset = this._focusViewOffset();
        this._setViewOffset(offset.x, offset.y);
        this.controls.update();
      }
      this._flight = null;
    };
    this.controls.addEventListener("start", this._onControlStart);

    this.graphGroup = new THREE.Group();
    this.scene.add(this.graphGroup);

    this._buildBackdrop();

    /* AstrBot 插件页是不透明 origin，相对路径起不了 Worker，只能走 Blob。 */
    this._workerUrl = URL.createObjectURL(new Blob([__GRAPH_3D_WORKER_SOURCE__], { type: "text/javascript" }));
    this.worker = new Worker(this._workerUrl);
    this.worker.onmessage = ({ data }: MessageEvent<LayoutMessage>) => this._onLayout(data);
    this.worker.onerror = (event: ErrorEvent) => {
      const message = event.error?.stack || event.message || '3D Worker 加载失败';
      this.callbacks.onError?.(message);
      console.error('[livingmemory] 3D Worker error', event);
    };

    this._bindPointerEvents();

    this._listen(document, "visibilitychange", () => {
      /* 切到后台立刻停帧：浏览器本来也会节流 rAF，但 setTimeout 链不会。 */
      if (document.hidden) this._stopFrames();
      else this._schedule();
    });
    this._listen(window, "resize", () => this.resize());
    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(container);
    this.resize();
  }

  /* ================================================================
     远景：星空 + 星云条
     ================================================================ */
  _buildBackdrop(): void {
    const dustCount = STAR_COUNT + WISP_COUNT;
    const dust = new Float32Array(dustCount * 3), dustColors = new Float32Array(dustCount * 3);
    const dustSizes = new Float32Array(dustCount), dustAlphas = new Float32Array(dustCount);
    /* 星色偏冷白/暖白混搭，星云偏蓝紫青 —— 与节点色板拉开，不抢主角。 */
    const starPalette: any = [
      new THREE.Color("#dbe6ff"),
      new THREE.Color("#ffe9cc"),
      new THREE.Color("#a8c2ff"),
      new THREE.Color("#f5f7ff"),
    ];
    const wispPalette: any = [
      new THREE.Color("#2f58a8"),
      new THREE.Color("#1f6e8c"),
      new THREE.Color("#4f4696"),
      new THREE.Color("#3b739e"),
    ];
    for (let i = 0; i < dustCount; i++) {
      const isWisp = i >= STAR_COUNT;
      /* 黄金角球面撒点：均匀且无接缝，比随机球面便宜。 */
      const angle = i * 2.3999632297, h = 1 - 2 * (i + 0.5) / dustCount;
      const seed = (i * 0.61803398875) % 1;
      const radius = isWisp ? 900 + seed * 2600 : 1400 + (i % 29) * 105;
      const circle = Math.sqrt(1 - h * h);
      dust.set([Math.cos(angle) * circle * radius, h * radius, Math.sin(angle) * circle * radius], i * 3);
      if (isWisp) {
        wispPalette[i % wispPalette.length].toArray(dustColors, i * 3);
        dustSizes[i] = 18 + seed * 28;
        /* 星云很暗、很大：单点几乎看不见，叠起来才是雾。 */
        dustAlphas[i] = 0.032;
      } else {
        starPalette[i % starPalette.length].toArray(dustColors, i * 3);
        dustSizes[i] = 1.3 + seed ** 2 * 2.5;
        dustAlphas[i] = 0.36;
      }
    }
    const dustGeometry = new THREE.BufferGeometry();
    dustGeometry.setAttribute("position", new THREE.BufferAttribute(dust, 3));
    dustGeometry.setAttribute("color", new THREE.BufferAttribute(dustColors, 3));
    dustGeometry.setAttribute("aSize", new THREE.BufferAttribute(dustSizes, 1));
    dustGeometry.setAttribute("aAlpha", new THREE.BufferAttribute(dustAlphas, 1));
    this.dust = new THREE.Points(
      dustGeometry,
      new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        uniforms: { dpr: { value: this.renderer.getPixelRatio() } },
        /* 星尘用高斯衰减，星云用更陡的衰减 —— 一个像针尖，一个像雾团。 */
        vertexShader: `attribute vec3 color; attribute float aSize; attribute float aAlpha; uniform float dpr;
          varying vec3 vColor; varying float vAlpha;
          void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);gl_PointSize=aSize*dpr;vColor=color;vAlpha=aAlpha;}`,
        fragmentShader: `varying vec3 vColor; varying float vAlpha;
          void main(){float r=length(gl_PointCoord-.5)*2.;if(r>1.)discard;
            float falloff=exp(-r*r*mix(2.6,5.5,step(.15,vAlpha)));
            gl_FragColor=vec4(vColor,falloff*(1.-r*r)*vAlpha);#include <colorspace_fragment>}`,
      })
    );
    this.scene.add(this.dust);
  }

  declare _onControlStart?: () => void;

  /* ================================================================
     指针与键盘
     ================================================================ */
  _bindPointerEvents(): void {
    /* 多指 / 连续按下时把列表清空，避免 OrbitControls 抢走 pointerup 后
       手势状态残留（否则下一次单击会被误判成拖拽）。 */
    this._listen(this.canvas, "pointerdown", (event) => {
      const typedEvent = event as PointerEvent;
      if (!this._pointers.size) {
        this._pointerStart = { x: typedEvent.clientX, y: typedEvent.clientY };
        this._gestureMoved = false;
      } else this._gestureMoved = true;
      this._pointers.add(typedEvent.pointerId);
      this._clearHover();
    });
    this._listen(this.canvas, "pointermove", (event) => {
      const typedEvent = event as PointerEvent;
      if (this._pointers.size) {
        /* 按下后移动超过 4px 就算拖拽，抬起时不当点击。 */
        if (this._pointerStart && Math.hypot(typedEvent.clientX - this._pointerStart.x, typedEvent.clientY - this._pointerStart.y) > 4) {
          this._gestureMoved = true;
        }
        return;
      }
      /* hover 走 rAF 节流：pointermove 频率可以到 500Hz，逐次拾取会卡。 */
      if (this._hoverFrame !== null) cancelAnimationFrame(this._hoverFrame);
      this._hoverFrame = requestAnimationFrame(() => {
        this._hoverFrame = null;
        const index = this._hit(typedEvent.clientX, typedEvent.clientY);
        if (index === this._hover) return;
        this._hover = index;
        this._syncGravityHold();
        this._updateRelations();
        this.canvas.style.cursor = index < 0 ? "grab" : "pointer";
        if (this.uniforms?.hover) this.uniforms.hover.value = index;
        this._buildLabels();
        this._schedule();
      });
    });
    this._listen(this.canvas, "pointerup", (event) => {
      const typedEvent = event as PointerEvent;
      const click = this._pointers.size === 1 && !this._gestureMoved && typedEvent.button === 0;
      this._pointers.delete(typedEvent.pointerId);
      if (!click || !this._ready) return;
      /* 触摸没有 hover，命中半径放大到 18px 才点得中。 */
      const index = this._hit(typedEvent.clientX, typedEvent.clientY, typedEvent.pointerType === "touch" ? 18 : 8);
      if (index >= 0) {
        const id = this.graph!.nodes[index].id;
        this.selectNode(id);
        this.callbacks.onNodeClick?.(id);
      } else {
        this.clearSelection();
        this.callbacks.onBackgroundClick?.();
      }
    });
    this._listen(this.canvas, "pointercancel", (event) => {
      const typedEvent = event as PointerEvent;
      this._pointers.delete(typedEvent.pointerId);
      this._gestureMoved = true;
    });
    this._listen(this.canvas, "pointerleave", () => this._clearHover());
    this._listen(this.canvas, "keydown", (event) => {
      const typedEvent = event as KeyboardEvent;
      if (typedEvent.key === "Escape") { this.clearSelection(); this.callbacks.onBackgroundClick?.(); }
    });
  }

  _listen(target: EventTarget, name: string, callback: EventListener): void {
    target.addEventListener(name, callback);
    this._listeners.push({ target, name, callback });
  }

  /* ================================================================
     数据装载
     ================================================================ */
  loadData(payload: GraphPayload, options: Graph3DLoadOptions = {}): void {
    this._onLayoutDone = options.onLayoutDone;
    /* 同一个 payload 对象 = 重复渲染，直接幂等返回，别重算布局。 */
    if (this._payload === payload) {
      if (this._ready) {
        if (!this.selection) this.clearSelection();
        this._onLayoutDone?.();
      }
      return;
    }
    this._payload = payload;
    this._stopFrames();
    this._gravity = null;
    this._pulseClock = 0;
    /* 世代号：旧布局回来时对不上就丢掉，防止闪烁。 */
    this._generation++;
    this._flight = null;
    this._ready = false;
    this._clearHover();
    this._disposeGraph();
    this._relationCommunity = -1;
    this._communityRanges = null;

    try {
      this.graph = prepareGraph(payload.snapshot);
    } catch (error: any) {
      const message = error?.stack || error?.message || '3D 数据准备失败';
      this.callbacks.onError?.(message);
      console.error('[livingmemory] 3D prepareGraph failed', error);
      return;
    }
    /* 选中项在新图里不存在就清掉（否则会停在一个幽灵节点上）。 */
    if (this.selection?.type === "node" && !this.graph.nodeIndex.has(this.selection.id)) this.selection = null;

    this.graphGroup.visible = false;
    this._buildBuffers();

    /* 空图：不发 Worker，直接进 ready 并把空白标签层画好。 */
    if (!this.graph.nodes.length) {
      this.worker!.postMessage({ nodes: [], links: [] });
      this.selection = null;
      this._ready = true;
      this._buildLabels();
      this._schedule();
      this._onLayoutDone?.();
      return;
    }
    try {
      this.worker!.postMessage({
        generation: this._generation,
        nodes: this.graph.nodes.map(({ id, type, size, weight, community, atomType }: any) => ({ id, type, size, weight, community, atomType })),
        links: this.graph.links,
        adjacency: this.graph.adjacency,
      });
    } catch (error: any) {
      const message = error?.stack || error?.message || '3D Worker 消息发送失败';
      this.callbacks.onError?.(message);
      console.error('[livingmemory] 3D Worker postMessage failed', error);
    }
  }

  /** Worker 回包：接管位置、重建引力、构建尘埃与弧线、最后适配视角。 */
  _onLayout(data: LayoutMessage): void {
    if (data.generation !== this._generation) return;
    if ((data as any).layoutError) {
      this._ready = false;
      this.callbacks.onError?.((data as any).layoutError);
      console.error('[livingmemory] 3D layout worker failed', data);
      return;
    }
    if (!data.positions || !data.indices || !data.hubs || !data.communityRadii) {
      const message = '3D 布局返回不完整数据';
      this.callbacks.onError?.(message);
      console.error('[livingmemory] 3D layout payload invalid', data);
      return;
    }
    const safePositions = new Float32Array(data.positions.length);
    for (let i = 0; i < data.positions.length; i++) {
      const value = Number(data.positions[i]);
      safePositions[i] = Number.isFinite(value) ? Math.max(-100000, Math.min(100000, value)) : 0;
    }
    this.positions.array.set(safePositions);
    this._gravity = new MemoryGravity(this.graph!, data);
    /* 先用 0 秒推进一次，把布局位置换算成「已叠加引力偏移」的初始位置。 */
    this._gravity.advance(0, this.positions.array as Float32Array);
    this._syncGravityHold();
    this.positions.needsUpdate = true;
    this.edgeGeometry().setIndex(new THREE.BufferAttribute(data.indices, 1));
    this.graph!.overviewCount = data.overviewCount;
    this._communityRanges = data.ranges;

    /* hub 排到标签候选的最前面（它们是用户第一眼该看到的）。 */
    const hubs = new Set<number>(data.hubs);
    this.graph!.labelOrder = [...hubs, ...this.graph!.labelOrder.filter((index: any) => !hubs.has(index))];
    const star = this.points.geometry.attributes.aStar;
    for (const hub of data.hubs) (star.array as Float32Array)[hub] = 1;
    star.needsUpdate = true;

    /* 包围球：以引力质心为球心，逐社区算到 hub 的距离 + 社区半径。 */
    const bounds = new THREE.Sphere(new THREE.Vector3().fromArray(this._gravity.center), 0);
    for (let community = 0; community < data.hubs.length; community++) {
      this._scratch.fromBufferAttribute(this.positions, data.hubs[community]);
      bounds.radius = Math.max(bounds.radius, bounds.center.distanceTo(this._scratch) + data.communityRadii[community] + 12);
    }
    this.points.geometry.boundingSphere = bounds;
    this.edgeGeometry().boundingSphere = this.points.geometry.boundingSphere;
    this.focusEdges.geometry.boundingSphere = this.points.geometry.boundingSphere;

    this._buildGalaxyDust(data);
    this._buildCommunityLinks(data);
    this.graphGroup.visible = true;
    this._ready = true;
    this._updateRelations();
    this._layoutMs = data.layoutMs;
    this._fitScene();
    /* 确保首次布局后镜头一定落在有限坐标上；异常数据不再把画面清空。 */
    if (![this.camera.position.x, this.camera.position.y, this.camera.position.z].every(Number.isFinite)) {
      this.camera.position.set(0, 0, Math.max(240, this._overviewDistance || 600));
      this.controls.target.set(0, 0, 0);
      this.controls.update();
    }
    this._buildLabels();
    if (this.selection) this._applySelection();
    this._schedule();
    this._onLayoutDone?.();
  }

  /** edgeGeometry 的窄访问器（可读性：每处都要非空断言）。 */
  edgeGeometry(): THREE.BufferGeometry {
    return this.edges.geometry;
  }

  /* ================================================================
     节点 / 关系缓冲
     ================================================================ */
  _buildBuffers(): void {
    const count = this.graph!.nodes.length;
    this.positions = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
    const colors = new Float32Array(count * 3), sizes = new Float32Array(count), indices = new Float32Array(count);
    const stars = new Float32Array(count), pulsars = new Float32Array(count);
    const color = new THREE.Color();
    /* 取色统一从 GraphShared 读，2D/3D 图例才不会对不上。 */
    const shared = (window as any).GraphShared;
    const nodeColors: Record<string, string> = shared?.readNodeColors?.() || this.colors;
    this.graph!.nodes.forEach((node: LayoutNode, i: number) => {
      color.set(nodeColors[node.type || "other"] || nodeColors.other).toArray(colors, i * 3);
      sizes[i] = node.size;
      indices[i] = i;
      /* person 天生带星光晕，hub 之后会被 Worker 提成 1。 */
      stars[i] = node.type === "person" ? 0.35 : 0;
      pulsars[i] = node.pulsar;
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", this.positions);
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute("aIndex", new THREE.BufferAttribute(indices, 1));
    geometry.setAttribute("aStar", new THREE.BufferAttribute(stars, 1));
    geometry.setAttribute("aPulsar", new THREE.BufferAttribute(pulsars, 1));
    geometry.setAttribute("aEmphasis", new THREE.BufferAttribute(new Float32Array(count), 1));
    this.uniforms = {
      focus: { value: 0 }, hover: { value: -1 }, dpr: { value: this.renderer.getPixelRatio() },
      viewDistance: { value: 650 }, pulseTime: { value: 0 },
    };
    /* 点大小随深度做 pow(·, .6) 的补偿 —— 远处星点缩得太快会整片消失。
       vAlpha 里的 smoothstep 让超出视野距离的点淡出，避免远景噪点。 */
    const material = new THREE.ShaderMaterial({
      uniforms: this.uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute vec3 color; attribute float aSize; attribute float aIndex; attribute float aEmphasis; attribute float aStar; attribute float aPulsar;
        uniform float focus; uniform float hover; uniform float dpr; uniform float viewDistance; uniform float pulseTime;
        varying vec3 vColor; varying float vAlpha; varying float vStar; varying float vCore; varying float vPulsar; varying float vEmission; varying float vRing; varying vec2 vBeam;
        void main(){vec4 p=modelViewMatrix*vec4(position,1.);gl_Position=projectionMatrix*p;
        float linked=step(.5,aEmphasis);float chosen=step(1.5,aEmphasis);float hovered=1.-step(.5,abs(aIndex-hover));
        gl_PointSize=clamp(aSize*14.*dpr,4.,90.*dpr);
        vColor=mix(color,vec3(1.,.8,.48),max(chosen,hovered*.5));
        vStar=aStar*(.85+.15*sin(pulseTime*.5+aIndex));vPulsar=aPulsar;
        vCore=mix(aStar<.01?1.:aStar>.9?.85:.55,1.,max(chosen,hovered));
        vEmission=aPulsar*pow(.5+.5*sin(pulseTime*1.3+aIndex*2.399963),5.);
        vBeam=vec2(cos(pulseTime*.6+aIndex),sin(pulseTime*.6+aIndex));
        vRing=.18+fract(pulseTime*.23+aIndex*.37)*.75;
        vAlpha=max(hovered,mix(1.,mix(.09,1.,linked),focus));}`,
      /* 核心高斯 + 外辉光 + 星光晕 + 十字星芒 + 脉冲星信标（扫过的光锥 + 扩散环）。 */
      fragmentShader: `varying vec3 vColor; varying float vAlpha; varying float vStar; varying float vCore; varying float vPulsar; varying float vEmission; varying float vRing; varying vec2 vBeam;
        void main(){vec2 point=gl_PointCoord-.5;float r=length(point)*2.;
        if(r>1.)discard;float core=exp(-r*r*48.);float glow=exp(-r*r*10.)*.13;
        float corona=vStar*exp(-r*r*3.)*.075;
        float spike=max(0.,vStar-.35)*(exp(-abs(point.x)*42.)*exp(-abs(point.y)*5.)+exp(-abs(point.y)*42.)*exp(-abs(point.x)*5.))*.18;
        float emission=0.;
        if(vPulsar>0.){float beam=exp(-abs(dot(point,vec2(-vBeam.y,vBeam.x)))*55.)*exp(-r*2.5);
          float ring=exp(-pow((r-vRing)*35.,2.))*.12*(1.-vRing);
          emission=vEmission*(beam*.25+ring)+vPulsar*exp(-r*r*2.8)*.025;}
        vec3 tint=mix(vColor,vec3(.96,.98,1.),core*.65);tint=mix(tint,vec3(.86,.94,1.),min(.45,emission*.6));
        gl_FragColor=vec4(tint,(core*vCore+glow+corona+spike+emission)*vAlpha);
        #include <colorspace_fragment>
        }`,
    });
    // 先用稳定的点材质保证节点可见，复杂发光效果在后续材质层叠加。
    const visibleMaterial = new THREE.PointsMaterial({ color: '#d9d1bd', size: 5, sizeAttenuation: false, transparent: false, opacity: 1, depthWrite: false });
    this.points = new THREE.Points(geometry, visibleMaterial);
    this.graphGroup.add(this.points);

    /* 关系线：索引决定绘制顺序（概览段在前），drawRange 切“概览 / 全部”。 */
    const lineIndices = new Uint32Array(this.graph!.links.length * 2);
    this.graph!.links.forEach((link: any, i: any) => {
      lineIndices[i * 2] = link.source; lineIndices[i * 2 + 1] = link.target;
    });
    const edgeGeom = new THREE.BufferGeometry().setAttribute("position", this.positions);
    edgeGeom.setIndex(new THREE.BufferAttribute(lineIndices, 1));
    this.edges = new THREE.LineSegments(edgeGeom,
      new THREE.LineBasicMaterial({ color: "#9fb4f0", transparent: true, depthWrite: false }));
    this.graphGroup.add(this.edges);

    const focusGeometry = new THREE.BufferGeometry().setAttribute("position", this.positions);
    focusGeometry.setIndex([]);
    this.focusEdges = new THREE.LineSegments(focusGeometry,
      new THREE.LineBasicMaterial({ color: "#d6e2ff", transparent: true, opacity: 0.6, depthWrite: false }));
    this.graphGroup.add(this.focusEdges);

    this._updateRelations();
  }

  /* ================================================================
     星系尘埃：核球 / 旋臂 / 星云雾

     每个节点撒 14 颗尘埃（上限 28000 颗）。尘埃不是随机漂浮的，
     而是按「节点所在社区 + 节点在盘面里的位置」贴着旋臂铺：
       · 盘类星系：沿切向拉长（镜像旋臂走向），法向压得很薄；
       · 团簇/椭圆：各向同性的体积光。
     每 7 颗里抽一颗做星系的核球（bulge），把中央照亮。
     ================================================================ */
  _buildGalaxyDust(data: LayoutMessage): void {
    if (!this.graph!.nodes.length) return;
    const count = Math.min(28000, Math.max(800, this.graph!.nodes.length * 14));
    const positions = new Float32Array(count * 3), centers = new Float32Array(count * 3), spins = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3), sizes = new Float32Array(count), systems = new Float32Array(count), haze = new Float32Array(count);
    /* 每种形态一套暖/中/冷三段色，模拟从核球到外盘的温度梯度。 */
    const palettes: Record<number, THREE.Color[]> = {
      0: [new THREE.Color("#b2a6ff"), new THREE.Color("#6fe8d8"), new THREE.Color("#7caeff")],
      1: [new THREE.Color("#ffca8e"), new THREE.Color("#9db6ff"), new THREE.Color("#63b3ff")],
      2: [new THREE.Color("#ffba7a"), new THREE.Color("#b4b8ff"), new THREE.Color("#7ac2ff")],
      3: [new THREE.Color("#ffd4be"), new THREE.Color("#c4a6ff"), new THREE.Color("#7caeff")],
      4: [new THREE.Color("#ffd29c"), new THREE.Color("#8eb4ff"), new THREE.Color("#66e3ff")],
      5: [new THREE.Color("#fff0d0"), new THREE.Color("#f5b878"), new THREE.Color("#d48f78")],
    };
    const coreTint = new THREE.Color("#fff1d6"), nebulaRose = new THREE.Color("#f5a8cb"), tint = new THREE.Color();
    for (let i = 0; i < count; i++) {
      /* 尘埃按节点轮转：每颗节点分到 14 颗，天然保证均摊。 */
      const node = i % this.graph!.nodes.length, community = data.communityIds[node], center = data.hubs[community] * 3;
      const radius = data.communityRadii[community], frame = community * 9;
      const gType = data.galaxyTypes ? data.galaxyTypes[community] : 1;
      const isDisk = gType >= 1 && gType <= 4;
      const seed = (i * 0.61803398875) % 1;
      const u1 = ((i * 0.75487766625 + 0.19) % 1) * 2 - 1;
      const u2 = ((i * 0.41421356237 + 0.47) % 1) * 2 - 1;
      const u3 = ((i * 0.73205080757 + 0.83) % 1) * 2 - 1;
      const bellW = (u1 + u2 + u3) / 3;
      const offset = i * 3;
      /* frames 列优先：u / v / w 三条轴。 */
      const ux = data.frames[frame], uy = data.frames[frame + 1], uz = data.frames[frame + 2];
      const vx = data.frames[frame + 3], vy = data.frames[frame + 4], vz = data.frames[frame + 5];
      const wx = data.frames[frame + 6], wy = data.frames[frame + 7], wz = data.frames[frame + 8];
      const hx = data.positions[center], hy = data.positions[center + 1], hz = data.positions[center + 2];
      const palette = palettes[gType] || palettes[1];
      const warm = palette[0], mid = palette[1], cool = palette[2];

      if (isDisk && i % 7 === 0) {
        /* 核球：压扁的椭球（棒旋把它拉成棒），越靠外越稀。 */
        const angle = i * 2.3999632297;
        const bulgeFrac = Math.pow(seed, 1.35);
        const bulgeR = radius * (gType === 2 ? 0.28 : 0.23) * bulgeFrac;
        const bulgeW = radius * 0.044 * bellW * (1 - 0.5 * bulgeFrac);
        const ca = Math.cos(angle) * bulgeR * (gType === 2 ? 1.25 : 1);
        const sa = Math.sin(angle) * bulgeR * (gType === 2 ? 0.55 : 1);
        positions.set([
          hx + ux * ca + vx * sa + wx * bulgeW,
          hy + uy * ca + vy * sa + wy * bulgeW,
          hz + uz * ca + vz * sa + wz * bulgeW,
        ], offset);
        tint.copy(coreTint).lerp(warm, Math.min(1, bulgeFrac * 1.1)).toArray(colors, offset);
        haze[i] = i % 21 === 0 ? 1 : 0;
        sizes[i] = haze[i] ? 32 + seed * 24 : 1.1 + seed ** 2 * 2.2;
      } else {
        const nx = data.positions[node * 3], ny = data.positions[node * 3 + 1], nz = data.positions[node * 3 + 2];
        const dx = nx - hx, dy = ny - hy, dz = nz - hz;
        const distNorm = Math.min(1, Math.hypot(dx, dy, dz) / radius);
        if (isDisk) {
          /* 盘面内：把节点相对中心的向量投影到 u/v，得到切向再沿它抖，
             这样尘埃自然贴着该处的旋臂/环，而不是糊成一团。 */
          const lx = dx * ux + dy * uy + dz * uz, ly = dx * vx + dy * vy + dz * vz;
          const len = Math.hypot(lx, ly);
          const rx = len > 1e-4 ? lx / len : Math.cos(i * 2.3999632297);
          const ry = len > 1e-4 ? ly / len : Math.sin(i * 2.3999632297);
          const v1 = ((i * 0.30901699437 + 0.29) % 1) * 2 - 1;
          const v2 = ((i * 0.86602540378 + 0.61) % 1) * 2 - 1;
          const bellR = (u1 - u2) * 0.5, bellT = (v1 + v2 + u3) / 3;
          /* 径向抖动小、切向抖动大 = 旋臂沿走向延伸；法向只有千分之几 = 极薄盘。 */
          const dr = bellR * radius * (gType === 3 ? 0.022 + 0.044 * seed : 0.014 + 0.030 * seed);
          const dt = bellT * radius * (0.028 + 0.075 * seed);
          const dw = bellW * radius * (0.005 + 0.013 * seed * (1 - 0.35 * distNorm));
          const du = dr * rx - dt * ry, dv = dr * ry + dt * rx;
          positions.set([
            nx + ux * du + vx * dv + wx * dw,
            ny + uy * du + vy * dv + wy * dw,
            nz + uz * du + vz * dv + wz * dw,
          ], offset);
        } else {
          /* 团簇 / 椭圆：各向同性体积光，椭圆铺得更开一点。 */
          const angle = i * 2.3999632297, height = 1 - 2 * (i + 0.5) / count, circle = Math.sqrt(1 - height * height);
          const spread = radius * (gType === 5 ? 0.03 + 0.09 * seed * seed : 0.02 + 0.07 * seed * seed);
          positions.set([nx + Math.cos(angle) * circle * spread,
            ny + Math.sin(angle) * circle * spread, nz + height * spread], offset);
        }
        /* 内暖外冷：0.38 半径以内从暖色过渡到中色，之外过渡到冷色。 */
        if (distNorm < 0.38) tint.copy(warm).lerp(mid, distNorm / 0.38);
        else tint.copy(mid).lerp(cool, (distNorm - 0.38) / 0.62);
        /* summary 节点与高价值节点套一层玫瑰色星云，让“内容”在视觉上有体温。 */
        if (gType !== 5 && (this.graph!.nodes[node].type === "summary" || this.graph!.nodes[node].pulsar > 0)) {
          tint.lerp(nebulaRose, 0.26);
        }
        tint.toArray(colors, offset);
        const hazeStride = gType === 3 || gType === 0 ? 9 : 13;
        haze[i] = i % hazeStride === 0 ? 1 : 0;
        sizes[i] = haze[i] ? 24 + seed * 24 : 1.1 + seed ** 3 * 2.5;
      }
      centers.set([hx, hy, hz], offset);
      /* aSpin 是社区自转轴，着色器里用它把尘埃绕中心转，与节点同相位。 */
      spins.set([wx, wy, wz], offset);
      systems[i] = community;
    }

    /* 每个社区自转相位一个 texel（R 通道），每帧由主线程写入。 */
    this._galaxyPhases = new THREE.DataTexture(
      new Float32Array(data.hubs.length * 4), data.hubs.length, 1, THREE.RGBAFormat, THREE.FloatType);
    this._galaxyPhases.needsUpdate = true;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aCenter", new THREE.BufferAttribute(centers, 3));
    geometry.setAttribute("aSpin", new THREE.BufferAttribute(spins, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute("aSystem", new THREE.BufferAttribute(systems, 1));
    geometry.setAttribute("aHaze", new THREE.BufferAttribute(haze, 1));
    geometry.boundingSphere = this.points.geometry.boundingSphere;
    const material = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: {
        uPhase: { value: this._galaxyPhases }, uSystems: { value: data.hubs.length }, uOpacity: { value: 1 },
        dpr: this.uniforms.dpr, viewDistance: this.uniforms.viewDistance,
      },
      /* 顶点里绕 aCenter 用 Rodrigues 公式转 p，角度来自 uPhase 贴图。 */
      vertexShader: `attribute vec3 aCenter;attribute vec3 aSpin;attribute vec3 color;
        attribute float aSize;attribute float aSystem;attribute float aHaze;
        uniform sampler2D uPhase;uniform float uSystems;uniform float dpr;uniform float viewDistance;
        varying vec3 vColor;varying float vHaze;varying float vDepth;
        void main(){float angle=texture2D(uPhase,vec2((aSystem+.5)/uSystems,.5)).r;
          vec3 p=position-aCenter;float c=cos(angle),s=sin(angle);
          p=aCenter+p*c+cross(aSpin,p)*s+aSpin*dot(aSpin,p)*(1.-c);
          vec4 view=modelViewMatrix*vec4(p,1.);gl_Position=projectionMatrix*view;
          gl_PointSize=clamp(aSize*dpr*pow(abs(viewDistance/view.z),.6),.8,90.*dpr);
          vColor=color;vHaze=aHaze;vDepth=1.-smoothstep(1.5,5.,-view.z/viewDistance);}`,
      /* 普通尘埃是小亮点，haze 走更宽更淡的雾团。 */
      fragmentShader: `uniform float uOpacity;varying vec3 vColor;varying float vHaze;varying float vDepth;
        void main(){float r=length(gl_PointCoord-.5)*2.;if(r>1.)discard;
          float edge=1.-r*r;
          float light=mix(exp(-r*r*8.5)*.22,exp(-r*r*3.6)*edge*.026,vHaze);
          gl_FragColor=vec4(vColor,light*vDepth*uOpacity);
          #include <colorspace_fragment>
        }`,
    });
    this.galaxyDust = new THREE.Points(geometry, material);
    this.graphGroup.add(this.galaxyDust);
  }

  /* ================================================================
     星系间弧线与潮汐星流

     每条社区间连线画成一条向外弯的贝塞尔（所有弧都朝同一侧弯），
     弧上再撒 42 颗星尘作为“潮汐流”——被剥离的恒星沿岸漂流的意象。
     ================================================================ */
  _buildCommunityLinks(data: LayoutMessage): void {
    this._bundleCount = data.bundleWeights.length;
    if (!this._bundleCount) return;
    const positions: number[] = [], colors: number[] = [], color = new THREE.Color("#8fa6e8");
    const streamCount = this._bundleCount * 42;
    const streamPositions = new Float32Array(streamCount * 3), streamColors = new Float32Array(streamCount * 3);
    const streamSizes = new Float32Array(streamCount), streamHaze = new Float32Array(streamCount);
    const streamWarm = new THREE.Color("#d9c8ff"), streamCool = new THREE.Color("#73a8ff"), streamTint = new THREE.Color();
    let streamIdx = 0;
    const segments = 16;
    for (let i = 0; i < this._bundleCount; i++) {
      const source = data.bundlePairs[i * 2], target = data.bundlePairs[i * 2 + 1];
      const a = new THREE.Vector3().fromBufferAttribute(this.positions, data.hubs[source]);
      const b = new THREE.Vector3().fromBufferAttribute(this.positions, data.hubs[target]);
      const dir = b.clone().sub(a);
      /* 法线/副法线构成弧的弯曲平面；固定参考向量的叉乘保证两侧弧都朝同一边凸。 */
      const normal = dir.clone().cross(new THREE.Vector3(0.3, 0.8, 0.5)).normalize();
      const binormal = dir.clone().cross(normal).normalize();
      const bend = Math.min(a.distanceTo(b) * 0.14, (data.communityRadii[source] + data.communityRadii[target]) * 0.3);
      const curve = new THREE.CubicBezierCurve3(a, a.clone().lerp(b, 0.32).addScaledVector(normal, bend),
        a.clone().lerp(b, 0.68).addScaledVector(normal, bend), b);
      /* 强度按 log 压：最强的桥也不会把整张图照白。 */
      const intensity = 0.35 + 0.65 * Math.log1p(data.bundleWeights[i]) / Math.log1p(data.bundleWeights[0]);

      for (let segment = 0; segment < segments; segment++) {
        const t0 = segment / segments, t1 = (segment + 1) / segments;
        positions.push(...curve.getPoint(t0).toArray(), ...curve.getPoint(t1).toArray());
        /* 两端淡出：sin(πt) 在 t=0/1 处归零，弧线不会硬生生截断在 hub 上。 */
        for (const t of [t0, t1]) {
          const arcFade = (0.35 + 0.65 * Math.sin(Math.PI * t)) * intensity;
          colors.push(color.r * arcFade, color.g * arcFade, color.b * arcFade);
        }
      }

      const span = a.distanceTo(b);
      for (let s = 0; s < 42; s++) {
        const idx = i * 42 + s;
        const t = 0.08 + 0.84 * ((idx * 0.61803398875) % 1);
        const pt = curve.getPoint(t);
        /* 沿弧法线做各向扩散，形成有一定宽度的流带。 */
        const scatterAngle = idx * 2.3999632297;
        const spread = Math.min(48, span * 0.055) * (((idx * 0.75487766625) % 1) ** 1.4);
        pt.addScaledVector(normal, Math.cos(scatterAngle) * spread);
        pt.addScaledVector(binormal, Math.sin(scatterAngle) * spread);
        streamPositions.set([pt.x, pt.y, pt.z], streamIdx * 3);
        /* 中段偏暖（离两端远）、近端偏冷，读起来像被拉出的潮汐尾。 */
        streamTint.copy(streamWarm).lerp(streamCool, Math.abs(t - 0.5) * 2).multiplyScalar(0.65 + 0.35 * intensity).toArray(streamColors, streamIdx * 3);
        streamHaze[streamIdx] = s % 6 === 0 ? 1 : 0;
        streamSizes[streamIdx] = streamHaze[streamIdx] ? 22 + ((idx * 0.41421356) % 1) * 18 : 1.3 + ((idx * 0.7320508) % 1) * 1.8;
        streamIdx++;
      }
    }

    const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    this.communityLines = new THREE.LineSegments(geometry,
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.22, depthWrite: false }));
    this.graphGroup.add(this.communityLines);

    const streamGeometry = new THREE.BufferGeometry();
    streamGeometry.setAttribute("position", new THREE.BufferAttribute(streamPositions, 3));
    streamGeometry.setAttribute("color", new THREE.BufferAttribute(streamColors, 3));
    streamGeometry.setAttribute("aSize", new THREE.BufferAttribute(streamSizes, 1));
    streamGeometry.setAttribute("aHaze", new THREE.BufferAttribute(streamHaze, 1));
    streamGeometry.boundingSphere = this.points.geometry.boundingSphere;
    this.tidalStreams = new THREE.Points(streamGeometry, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uOpacity: { value: 1 }, dpr: this.uniforms.dpr, viewDistance: this.uniforms.viewDistance },
      vertexShader: `attribute vec3 color; attribute float aSize; attribute float aHaze;
        uniform float dpr; uniform float viewDistance; varying vec3 vColor; varying float vHaze;
        void main(){vec4 view=modelViewMatrix*vec4(position,1.);gl_Position=projectionMatrix*view;
          gl_PointSize=clamp(aSize*dpr*pow(abs(viewDistance/view.z),.6),.8,65.*dpr);vColor=color;vHaze=aHaze;}`,
      fragmentShader: `uniform float uOpacity; varying vec3 vColor; varying float vHaze;
        void main(){float r=length(gl_PointCoord-.5)*2.;if(r>1.)discard;
          float light=mix(exp(-r*r*7.5)*.26,exp(-r*r*3.4)*(1.-r*r)*.045,vHaze);
          gl_FragColor=vec4(vColor,light*uOpacity);#include <colorspace_fragment>}`,
    }));
    this.graphGroup.add(this.tidalStreams);
  }

  /* ================================================================
     视角
     ================================================================ */
  _fitScene(): void {
    this._updateHomeFrame();
    this.camera.position.copy(this._homePosition!);
    this.controls.target.copy(this._center!);
    this._setViewOffset(0, 0);
    this.controls.update();
    this._savedCamera = null;
  }

  /**
   * 计算“首页机位”：把整个包围球塞进视野所需距离。
   * 用 min(垂直半角, 水平半角) 是必须的 —— 窄屏时限制来自水平方向。
   */
  _updateHomeFrame(): void {
    const sphere = this.points.geometry.boundingSphere!;
    const center = sphere.center.clone();
    if (![center.x, center.y, center.z].every(Number.isFinite)) center.set(0, 0, 0);
    const radius = Number.isFinite(sphere.radius) && sphere.radius > 0 ? sphere.radius : 120;
    this._center = center;
    this._radius = Math.max(radius, 30);
    const fov = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const aspect = Number.isFinite(this.camera.aspect) && this.camera.aspect > 0 ? this.camera.aspect : 1;
    const angle = Math.min(fov, Math.atan(Math.tan(fov) * aspect));
    this._overviewDistance = Math.max(120, this._radius / Math.max(0.01, Math.sin(angle)) * 1.12);
    if (this.uniforms?.viewDistance) this.uniforms.viewDistance.value = this._overviewDistance;
    /* 远剪裁面要跟着放大，否则大图外缘会被裁掉。 */
    this.controls.maxDistance = Math.max(8000, this._overviewDistance * 3);
    this.camera.far = Math.max(12000, this._overviewDistance * 5);
    this.camera.updateProjectionMatrix();
    /* 远景星空跟着图一起放大，否则大图上背景会“贴脸”。 */
    this.dust?.scale.setScalar(Math.max(1, this._radius / 1800));
    /* 略微俯视 + 偏侧，形成 3/4 视角，比正视更有纵深。 */
    this._homePosition = this._center.clone().addScaledVector(new THREE.Vector3(0.03, 0.14, 1).normalize(), this._overviewDistance);
  }

  /* ================================================================
     选择
     ================================================================ */
  selectNode(id: number): void {
    this.selection = { type: "node", id };
    if (this._ready) this._applySelection();
  }

  selectMemory(id: number): void {
    this.selection = { type: "memory", id };
    if (this._ready) this._applySelection();
  }

  /** 选中 → 算出目标中心与合适距离，飞过去并把该子图高亮。 */
  _applySelection(): void {
    const selection = this.selection;
    if (!selection) return;
    const indices = selection.type === "node"
      ? [this.graph!.nodeIndex.get(selection.id) as number]
      : [...(this.graph!.memoryNodes.get(selection.id) || [])];
    if (!indices.length || indices[0] === undefined) { this.clearSelection(); return; }
    /* 只在第一次选中时存机位，连续点不同节点不会把“返回”的机位越推越远。 */
    if (!this._savedCamera) {
      this._savedCamera = {
        position: this.camera.position.clone(), target: this.controls.target.clone(), offset: { ...this._viewOffset },
      };
    }
    this._focusNodeIndices = indices;
    this._syncGravityHold();
    const target = this._selectionCenter();
    this._updateRelations();
    /* 取第 70 百分位距离当“视野半径”：忽略离群点，也不至于凑太近。 */
    const lengths: number[] = [];
    for (const index of this._highlightNodes) lengths.push(this._scratch.fromBufferAttribute(this.positions, index).distanceTo(target));
    lengths.sort((a: any, b: any) => a - b);
    const radius = lengths[Math.floor(lengths.length * 0.7)] || this._radius! * 0.1;
    const distance = Math.max(65, Math.min(this._overviewDistance! * 0.48,
      radius / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.25));
    /* 沿当前视线方向推近，不改变观察角度（用户不会失去方向感）。 */
    const direction = this.camera.position.clone().sub(this.controls.target).normalize();
    this._fly(target.clone().addScaledVector(direction, distance), target, 1, this._focusViewOffset());
    this._buildLabels();
  }

  _selectionCenter(): THREE.Vector3 {
    const center = new THREE.Vector3();
    for (const index of this._focusNodeIndices) center.add(this._scratch.fromBufferAttribute(this.positions, index));
    return center.divideScalar(this._focusNodeIndices.length || 1);
  }

  /** 右侧详情面板 / 底部控制条会挡住画面，把镜头中心往反方向挪。 */
  _focusViewOffset(): ViewOffset {
    return this.width < 600 ? { x: 0, y: Math.min(150, this.height * 0.18) }
      : { x: Math.min(165, this.width * 0.2), y: 0 };
  }

  _setViewOffset(x: number, y: number): void {
    this._viewOffset.x = x; this._viewOffset.y = y;
    if (x === 0 && y === 0) this.camera.clearViewOffset();
    else this.camera.setViewOffset(this.width, this.height, x, y, this.width, this.height);
  }

  /* ================================================================
     关系可见性
     ================================================================ */
  _updateRelations(): void {
    if (!this.edges || !this.graph) return;

    /* 概览态下只画当前“注视社区”的本地关系（_updateRelationLevel 决定是哪个）。 */
    let start = 0, count = 0;
    if (this.showAllRelations) count = this.graph.links.length;
    else if (!this.selection && this._relationCommunity >= 0 && this._communityRanges) {
      start = this._communityRanges[this._relationCommunity * 2];
      count = this._communityRanges[this._relationCommunity * 2 + 1];
    }
    this.edgeGeometry().setDrawRange(start * 2, count * 2);
    this.edges.visible = count > 0;

    /* 其它层的透明度跟着选择状态走：选中时把环境压暗，突出子图。 */
    if (this.communityLines) {
      this.communityLines.visible = !this.showAllRelations;
      (this.communityLines.material as THREE.LineBasicMaterial).opacity = this.selection ? 0.08 : this._relationCommunity >= 0 ? 0.14 : 0.22;
    }
    if (this.tidalStreams) {
      this.tidalStreams.visible = !this.showAllRelations;
      (this.tidalStreams.material as THREE.ShaderMaterial).uniforms.uOpacity.value = this.selection ? 0.25 : this._relationCommunity >= 0 ? 0.55 : 1;
    }
    if (this.galaxyDust) (this.galaxyDust.material as THREE.ShaderMaterial).uniforms.uOpacity.value = this.selection ? 0.45 : 1;

    /* 边密度越高越该淡：几千条线全亮会把星点糊住。 */
    const density = Math.max(1, this.graph.links.length / Math.max(1, this.graph.nodes.length));
    (this.edges.material as THREE.LineBasicMaterial).opacity = this.selection ? 0.015 : this.showAllRelations
      ? Math.min(0.16, Math.max(0.045, 0.24 / Math.sqrt(density))) : 0.15;

    /* aEmphasis：0=普通 1=关联 2=被选中（着色器里据此提亮/加光）。 */
    const emphasis = this.points.geometry.attributes.aEmphasis;
    (emphasis.array as Float32Array).fill(0);
    this._highlightNodes = new Set();
    let links: number[] = [];
    if (this.selection?.type === "node") links = this.graph.adjacency[this.graph.nodeIndex.get(this.selection.id) as number] || [];
    else if (this.selection?.type === "memory") links = [...(this.graph.memoryLinks.get(this.selection.id) || [])];
    else if (this._hover >= 0) links = this.graph.adjacency[this._hover] || [];
    links = links.slice().sort((a: any, b: any) => this.graph!.links[b].weight - this.graph!.links[a].weight || a - b);
    /* 概览态上限 64 条：再多就成了毛线球。 */
    if (!this.showAllRelations) links = links.slice(0, 64);
    const lineIndices: number[] = [];
    for (const index of links) {
      const link = this.graph.links[index];
      if (!link) continue;
      lineIndices.push(link.source, link.target);
      this._highlightNodes.add(link.source).add(link.target);
      (emphasis.array as Float32Array)[link.source] = (emphasis.array as Float32Array)[link.target] = 1;
    }
    for (const index of this._focusNodeIndices || []) {
      (emphasis.array as Float32Array)[index] = 2;
      this._highlightNodes.add(index);
    }
    emphasis.needsUpdate = true;
    this.focusEdges.geometry.setIndex(lineIndices);
    this.focusEdges.visible = lineIndices.length > 0;
  }

  /**
   * 概览态下根据“相机离哪颗星系近、注视点在哪”选出当前社区。
   * 只在相机进入 3.2 倍社区半径内才切，避免远处晃一下就跳变。
   */
  _updateRelationLevel(): void {
    if (!this._ready || !this._gravity || !this.graph || !this.graph.nodes.length) return;
    let next = -1, nearest = 1.5;
    if (!this.showAllRelations && !this.selection) {
      for (let community = 0; community < this._gravity.hubs.length; community++) {
        this._scratch.fromBufferAttribute(this.positions, this._gravity.hubs[community]);
        const radius = this._gravity.communityRadii[community] || 1;
        const distance = this.camera.position.distanceTo(this._scratch) / radius;
        const attention = this.controls.target.distanceTo(this._scratch) / radius;
        if (distance < 3.2 && attention < nearest) { nearest = attention; next = community; }
      }
    }
    /* 换社区才重建：这一步会重排大量 DOM 标签，不能每帧跑。 */
    if (next !== this._relationCommunity) { this._relationCommunity = next; this._updateRelations(); this._buildLabels(); }
  }

  setShowAllRelations(show: boolean): void {
    this.showAllRelations = show;
    this._updateRelations();
    this._schedule();
  }

  setMotionEnabled(enabled: boolean): void {
    this.motionEnabled = enabled;
    /* 清掉时间戳：重新开启时第一帧不该补上一大段物理时间。 */
    this._lastMotionStamp = null;
    if (this._motionTimer !== null) clearTimeout(this._motionTimer);
    this._motionTimer = null;
    this._schedule();
  }

  /** 把“选中 + hover”同步给引力：这些节点要原地不动。 */
  _syncGravityHold(): void {
    if (!this._gravity) return;
    this._gravity.setHeld([...(this._focusNodeIndices || []), this._hover]);
    this._lastMotionStamp = null;
  }

  clearSelection(): void {
    this.selection = null;
    this._focusNodeIndices = [];
    this._syncGravityHold();
    this._updateRelations();
    if (this._savedCamera) {
      this._fly(this._savedCamera.position, this._savedCamera.target, 0, this._savedCamera.offset);
      this._savedCamera = null;
    } else if (this.uniforms?.focus) { this.uniforms.focus.value = 0; this._setViewOffset(0, 0); }
    this._buildLabels();
    this._schedule();
  }

  resetView(): void {
    this.selection = null;
    this._focusNodeIndices = [];
    this._syncGravityHold();
    this._savedCamera = null;
    this._updateRelations();
    if (this._ready && this.graph!.nodes.length) {
      this._updateHomeFrame();
      this._fly(this._homePosition!, this._center!, 0);
    }
    this._buildLabels();
  }

  /**
   * 镜头飞行。easeInOutQuint：起停都很软，长距离移动不会晕。
   * 「减少动态效果」时 duration 压到 1ms —— 直接跳到位，不播过渡。
   */
  _fly(position: THREE.Vector3, target: THREE.Vector3, focus: number, offset: ViewOffset = { x: 0, y: 0 }): void {
    this._flight = {
      fromPosition: this.camera.position.clone(), fromTarget: this.controls.target.clone(),
      position: position.clone(), target: target.clone(), fromFocus: this.uniforms?.focus?.value || 0, focus,
      fromOffset: { ...this._viewOffset }, offset,
      started: performance.now(),
      duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : 1050,
    };
    this._schedule();
  }

  /* ================================================================
     HUD 标签
     ================================================================ */
  _buildLabels(): void {
    this.labelLayer.replaceChildren();
    this._labels = [];
    if (!this._ready || !this.graph || !this.graph.nodes.length) return;

    const hubSet = new Set<number>(this._gravity?.hubs || []);
    const focusSet = new Set<number>(this._focusNodeIndices || []);
    /* 概览态：给每个 hub 一个名字；进入某颗星系时，改成该社区里最该看的十几个。 */
    const overview = this._relationCommunity < 0 ? [...hubSet].slice(0, 16)
      : this.graph.labelOrder.filter((index: any) => this._gravity && this._gravity.communityIds[index] === this._relationCommunity).slice(0, 12);
    const candidates = new Set<number>([this._hover, ...focusSet, ...(this.selection ? this._highlightNodes : overview)]);

    for (const index of candidates) {
      if (index < 0) continue;
      /* 24 个封顶：再多标签会糊成一片，也不可读。 */
      if (this._labels.length >= 24) break;
      const node = this.graph.nodes[index];
      const element = document.createElement("span");
      const role = index === this._hover || focusSet.has(index) ? " is-focus" : hubSet.has(index) ? " is-hub" : "";
      element.className = "space-node-label" + role;
      /* data-type 驱动 CSS 里的小色点（--label-dot）。 */
      if (node.type && element.dataset) element.dataset.type = node.type;
      element.textContent = node.label || node.canonical_value || "";
      this.labelLayer.appendChild(element);
      this._labels.push({ index, element });
    }
  }

  /* ================================================================
     拾取
     ================================================================ */
  /**
   * 屏幕坐标 → 节点下标。
   * 逐个投影所有节点（O(n)，但只用一次 Set 类运算），比 Raycaster 命中更稳：
   * 着色器里的 gl_PointSize 是动态的，Raycaster 的阈值很难对得上；
   * 同距离时取更靠前的（point.z 更小）那个。
   */
  _hit(clientX: number, clientY: number, radius: any = 8): number {
    if (!this._ready || !this.graph || !this.graph.nodes.length) return -1;
    this.camera.updateMatrixWorld();
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left, y = clientY - rect.top;
    let hit = -1, closest = radius * radius, depth = Infinity;
    for (let index = 0; index < this.graph.nodes.length; index++) {
      const point = this._scratch.fromBufferAttribute(this.positions, index).project(this.camera);
      if (point.z < -1 || point.z > 1) continue;
      const dx = (point.x * 0.5 + 0.5) * rect.width - x, dy = (-point.y * 0.5 + 0.5) * rect.height - y;
      const distance = dx * dx + dy * dy;
      if (distance < closest || (distance === closest && point.z < depth)) {
        hit = index; closest = distance; depth = point.z;
      }
    }
    return hit;
  }

  _clearHover(): void {
    if (this._hoverFrame !== null) cancelAnimationFrame(this._hoverFrame);
    this._hoverFrame = null;
    this._hover = -1;
    this._syncGravityHold();
    this._updateRelations();
    if (this.uniforms?.hover) this.uniforms.hover.value = -1;
    if (this.labelLayer) this._buildLabels();
    this._schedule();
  }

  /* ================================================================
     帧循环
     ================================================================ */
  _schedule(): void {
    if (!this._active || document.hidden || this._frame !== null) return;
    if (this._motionTimer !== null) clearTimeout(this._motionTimer);
    this._motionTimer = null;
    this._frame = requestAnimationFrame(this._render);
  }

  _render(now: number): void {
    this._frame = null;
    if (!this._active || document.hidden) return;
    const orbiting = this.motionEnabled && this._ready && !!this.graph && this.graph.nodes.length > 0;

    if (orbiting && this._gravity) {
      if (this._lastMotionStamp !== null) {
        /* 卡顿后最多补 0.1 秒物理：否则切回标签页会瞬间“快进”一大段。 */
        const seconds = Math.min(0.1, (now - this._lastMotionStamp) / 1000);
        if (this._gravity.movingCount > 0) {
          this._gravity.advance(seconds, this.positions.array as Float32Array);
          this.positions.needsUpdate = true;
          /* 把社区自转相位写进贴图：尘埃着色器与节点用同一个角度，不会错位。 */
          const phases = (this._galaxyPhases!.image as { data: Float32Array }).data;
          for (let community = 0; community < this._gravity.angles.length; community++) {
            phases[community * 4] = this._gravity.angles[community];
          }
          this._galaxyPhases!.needsUpdate = true;
        }
        this._pulseClock += seconds;
        if (this.uniforms?.pulseTime) this.uniforms.pulseTime.value = this._pulseClock;
      }
      this._lastMotionStamp = now;
    }

    if (this._flight) {
      const flight = this._flight;
      const t = Math.min(1, (now - flight.started) / flight.duration);
      const eased = t < 0.5 ? 16 * t ** 5 : 1 - (-2 * t + 2) ** 5 / 2;
      this.camera.position.lerpVectors(flight.fromPosition, flight.position, eased);
      this.controls.target.lerpVectors(flight.fromTarget, flight.target, eased);
      if (this.uniforms?.focus) this.uniforms.focus.value = THREE.MathUtils.lerp(flight.fromFocus, flight.focus, eased);
      this._setViewOffset(
        THREE.MathUtils.lerp(flight.fromOffset.x, flight.offset.x, eased),
        THREE.MathUtils.lerp(flight.fromOffset.y, flight.offset.y, eased));
      if (t === 1) this._flight = null;
      else this._schedule();
    }

    this.controls.update();
    this._updateRelationLevel();
    this.renderer.render(this.scene, this.camera);

    /* 标签投影 + 防重叠：后到的标签如果压住先到的就隐藏。 */
    const boxes: Box[] = [];
    for (const { index, element } of this._labels || []) {
      const point = this._scratch.fromBufferAttribute(this.positions, index).project(this.camera);
      const x = (point.x * 0.5 + 0.5) * this.width, y = (-point.y * 0.5 + 0.5) * this.height + 14;
      /* 宽度按字数估（中文 11px/字）：不必触发布局回流。 */
      const width = Math.min(150, (element.textContent || "").length * 11);
      const box: Box = { x: x - width / 2, y, width, height: 20 };
      const hidden = point.z < -1 || point.z > 1 || x < 0 || x > this.width || y < 0 || y > this.height ||
        boxes.some((other: any) => box.x < other.x + other.width && box.x + width > other.x && box.y < other.y + other.height && box.y + 20 > other.y);
      element.hidden = hidden;
      if (!hidden) {
        boxes.push(box);
        element.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px) translateX(-50%)`;
      }
    }

    /* 有动画时锁 30fps：星系自转够用了，省一半 GPU。
       但视图交互（拖拽/缩放）必须是 60fps，所以 _schedule 会先清掉这个定时器。 */
    if (orbiting && this._frame === null) {
      this._motionTimer = setTimeout(() => {
        this._motionTimer = null;
        this._schedule();
      }, Math.max(0, 1000 / 30 - (performance.now() - now)));
    }
  }

  _stopFrames(): void {
    if (this._frame !== null) cancelAnimationFrame(this._frame);
    if (this._hoverFrame !== null) cancelAnimationFrame(this._hoverFrame);
    if (this._motionTimer !== null) clearTimeout(this._motionTimer);
    this._frame = this._hoverFrame = null;
    this._motionTimer = this._lastMotionStamp = null;
  }

  /* ================================================================
     生命周期
     ================================================================ */
  /** 调试读数：只读，供临时实例验收实际 3D 状态。 */
  debugSnapshot(): Record<string, any> {
    return {
      active: this._active,
      ready: this._ready,
      nodes: this.graph?.nodes.length || 0,
      links: this.graph?.links.length || 0,
      graphChildren: this.graphGroup?.children.length || 0,
      sceneChildren: this.scene?.children.length || 0,
      camera: this.camera ? { x: this.camera.position.x, y: this.camera.position.y, z: this.camera.position.z, near: this.camera.near, far: this.camera.far } : null,
      positions: this.positions?.array ? { length: this.positions.array.length, finite: Array.from(this.positions.array).filter(Number.isFinite).length, sample: Array.from(this.positions.array.slice(0, 12)) } : null,
      bounds: this.points?.geometry?.boundingSphere ? { center: this.points.geometry.boundingSphere.center.toArray(), radius: this.points.geometry.boundingSphere.radius } : null,
      width: this.width,
      height: this.height,
      uniforms: Object.fromEntries(Object.entries(this.uniforms || {}).map(([key, value]: [string, any]) => [key, value?.value])),
      canvas: this.canvas ? { width: this.canvas.width, height: this.canvas.height } : null,
      labels: this._labels?.length || 0,
    };
  }

  setActive(active: boolean): void {
    this._active = active;
    this.controls.enabled = active;
    if (active) { this.resize(); this._schedule(); }
    else this._stopFrames();
  }

  resize(): void {
    const { width, height } = this.container!.getBoundingClientRect();
    if (!width || !height) return;
    this.width = width; this.height = height;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    if (this._ready && this.graph && this.graph.nodes.length) {
      if (!this.selection) this._fitScene();
      else {
        /* 选中态下重算而不是重飞：用户正在看这个节点，镜头不该动。 */
        this._updateHomeFrame();
        this._flight = null;
        this.controls.target.copy(this._selectionCenter());
        const offset = this._focusViewOffset();
        this._setViewOffset(offset.x, offset.y);
        this.controls.update();
      }
    }
    this._schedule();
  }

  _disposeGraph(): void {
    for (const object of this.graphGroup.children) {
      const mesh = object as THREE.Points & { geometry?: THREE.BufferGeometry; material?: THREE.Material | THREE.Material[] };
      mesh.geometry?.dispose();
      const material = mesh.material;
      if (Array.isArray(material)) material.forEach((item: any) => item.dispose());
      else material?.dispose();
    }
    this.graphGroup.clear();
    /* DataTexture 不挂在任何对象上，必须单独 dispose，否则显存泄漏。 */
    this._galaxyPhases?.dispose();
    this._galaxyPhases = null;
    this.galaxyDust = this.communityLines = this.tidalStreams = null;
    this._focusNodeIndices = [];
  }

  destroy(): void {
    this._active = false;
    this._stopFrames();
    this.worker?.terminate();
    if (this._workerUrl) URL.revokeObjectURL(this._workerUrl);
    if (this._onControlStart) this.controls.removeEventListener("start", this._onControlStart);
    this.controls.removeEventListener("change", this._schedule);
    this.controls.dispose();
    this._resizeObserver?.disconnect();
    for (const { target, name, callback } of this._listeners) target.removeEventListener(name, callback);
    this._listeners = [];
    this._disposeGraph();
    this.dust.geometry.dispose();
    (this.dust.material as THREE.Material).dispose();
    this.renderer.dispose();
    /* forceContextLoss：宿主页可能反复切换视图，不主动丢上下文会撞上
       WebGL 的 16 个上下文上限，页面会直接黑屏。 */
    this.renderer.forceContextLoss();
    this.container?.replaceChildren();
  }

  /* ================================================================
     诊断（运维面板 / 排查脚本读取，字段名沿用旧版）
     ================================================================ */
  getDiagnostics() {
    return {
      sourceNodes: this.graph?.nodes.length || 0, sourceEdges: this._payload?.snapshot.edges.length || 0,
      renderedRelations: this.edges ? this.edgeGeometry().drawRange.count / 2 : 0,
      drawCalls: this.renderer.info.render.calls, layoutMs: this._layoutMs || 0,
      framePending: this._frame !== null, layoutReady: this._ready, animating: !!this._flight,
      motionEnabled: this.motionEnabled, movingNodes: this._gravity?.movingCount || 0,
      cameraDistance: this.camera.position.distanceTo(this.controls.target),
      /* 新版诊断补充：星系形态与尘埃规模，用来确认渲染层真的建起来了。 */
      galaxies: this._gravity?.hubs.length || 0,
      galaxyDust: this.galaxyDust ? (this.galaxyDust.geometry.attributes.position.count || 0) : 0,
      tidalStreams: this.tidalStreams ? (this.tidalStreams.geometry.attributes.position.count || 0) : 0,
      relationCommunity: this._relationCommunity,
      labels: this._labels.length,
    };
  }
}
