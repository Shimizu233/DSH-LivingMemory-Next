'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');

function loadTypeScript(relativePath) {
  const result = esbuild.buildSync({
    entryPoints: [path.join(root, relativePath)],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require);
  return module.exports;
}

loadTypeScript('web/graph-topology.ts');
const core = loadTypeScript('web/graph-3d-core.ts');
const { MemoryGravity } = loadTypeScript('web/graph-3d-gravity.ts');

test('缺失 community 时 3D 布局、旋转矩阵与引力坐标均保持有限', () => {
  const snapshot = {
    nodes: [
      { id: 1, type: 'person', weight: 5 },
      { id: 2, type: 'topic', weight: 4 },
      { id: 3, type: 'fact', weight: 3 },
      { id: 4, type: 'person', weight: 2 },
      { id: 5, type: 'fact', weight: 1 },
      { id: 6, type: 'fact', weight: 1 },
    ],
    edges: [
      { source: 1, target: 2, weight: 2 },
      { source: 2, target: 3, weight: 1 },
      { source: 4, target: 5, weight: 1 },
    ],
    entries: [],
    memories: [],
  };
  const graph = core.prepareGraph(snapshot);
  assert.ok(graph.nodes.every((node) => Number.isInteger(node.community) && node.community >= 0));

  const result = core.createSimulation(graph);
  assert.ok(result.communities.every((group) => Number.isInteger(group.id) && group.id >= 0));
  assert.ok(Array.from(result.frames).every(Number.isFinite));
  result.simulation.tick(1);
  assert.ok(result.nodes.every((node) => [node.x, node.y, node.z, node.homeX, node.homeY, node.homeZ].every(Number.isFinite)));

  const positions = new Float32Array(result.nodes.flatMap((node) => [node.homeX, node.homeY, node.homeZ]));
  const gravity = new MemoryGravity(graph, {
    positions,
    hubs: new Uint32Array(result.communities.map((group) => group.hub)),
    communityIds: new Uint16Array(result.nodes.map((node) => node.community)),
    communityRadii: new Float32Array(result.communities.map((group) => group.radius)),
    frames: result.frames,
    parents: result.hierarchy.parents,
    order: result.hierarchy.order,
  });
  gravity.advance(0, positions);
  assert.ok(Array.from(positions).every(Number.isFinite));

  // d3-force-3d 会把 source/target 改成节点对象；关系线索引必须兼容。
  const mutatedLinks = result.simulation.force('links').links();
  const relations = core.communityRelations({ ...graph, links: mutatedLinks }, result.nodes, result.communities.length, result.hierarchy.parents);
  assert.ok(Array.from(relations.indices).every(Number.isFinite));
});
