'use strict';
/**
 * 测试用假 Cordis 上下文：模拟 DSH 0.2.2-alpha.2 的真实作用域形状。
 *
 * 模拟的服务作用域契约：
 *   · 根作用域：systemPrompt / credentials / webServer 由 ctx.inject 提供，
 *     tools **不在**根作用域；
 *   · tools 只在 agent.ctx 上（通过 agent/created 事件拿到）；
 *   · 未注入的服务读取会抛错。
 *
 * 这个 helper 让测试能在没有真实宿主的情况下走通「根作用域 apply → agent/created →
 * agent 作用域注册工具」的完整路径。
 */

function makeFakeCtx(options = {}) {
  const {
    apiKey = '',
    hasCredentials = true,
    hasWebServer = true,
    hasCommands = true,
    hasSessionProjections = true,
    hasAgents = true,
    sharedAgents = null,
    loggerTag = 'fake',
  } = options;

  const reg = {
    tools: [], sections: [], events: [], routes: [], injections: [], commands: [], projections: [], restrictions: [], effects: [],
  };
  const liveAgents = sharedAgents || [];

  const logger = {
    tag: loggerTag,
    info() { void this.tag; },
    warn() { void this.tag; },
    error() { void this.tag; },
    debug() { void this.tag; },
  };

  function trackEffect(fn) {
    const cleanup = fn();
    let active = true;
    const dispose = () => {
      if (!active) return;
      active = false;
      const index = reg.effects.indexOf(dispose);
      if (index >= 0) reg.effects.splice(index, 1);
      if (typeof cleanup === 'function') cleanup();
    };
    reg.effects.push(dispose);
    return dispose;
  }

  /** 子作用域：把请求的依赖挂上去，作为 ctx.inject 的回调参数 */
  function childCtxFor(deps) {
    const child = {
      effect: trackEffect,
      on() { return () => {}; },
      logger,
    };
    for (const dep of deps) {
      if (dep === 'systemPrompt') {
        child.systemPrompt = ctx.systemPrompt;   // 真实宿主里 systemPrompt 也是服务，可选注入后从子 ctx 取
      }
      if (dep === 'credentials' && hasCredentials) {
        child.credentials = { resolve: async () => apiKey };
      }
      if (dep === 'webServer' && hasWebServer) {
        child.webServer = {
          register(route) { reg.routes.push(route); return () => { const i = reg.routes.indexOf(route); if (i >= 0) reg.routes.splice(i, 1); }; },
        };
      }
      if (dep === 'commands' && hasCommands) {
        child.commands = {
          register(def) {
            reg.commands.push(def);
            return () => { const i = reg.commands.indexOf(def); if (i >= 0) reg.commands.splice(i, 1); };
          },
        };
      }
      if (dep === 'sessionProjections' && hasSessionProjections) {
        child.sessionProjections = {
          async register(def) {
            reg.projections.push(def);
            return { stateOf(session) { return (session?.snapshotEvents?.() || []).reduce((state, event) => def.apply(state, event), def.init()); } };
          },
        };
      }
      if (dep === 'agents' && hasAgents) {
        child.agents = {
          list: () => [...liveAgents],
          get: (id) => liveAgents.find((agent) => agent.session.id === id),
        };
      }
    }
    return child;
  }

  const ctx = {
    logger,
    systemPrompt: {
      section(s) { reg.sections.push(s); return () => { const i = reg.sections.indexOf(s); if (i >= 0) reg.sections.splice(i, 1); }; },
    },
    effect: trackEffect,
    on(evt, fn, opts) { reg.events.push({ evt, fn, opts }); return () => { /* ignore */ }; },
    inject(deps, cb) {
      reg.injections.push(deps);
      const child = childCtxFor(deps);
      const ok = deps.every((d) => child[d] !== undefined);
      if (ok) cb(child);
      return () => { /* ignore */ };
    },
  };

  /** 模拟 agent 创建：返回 agent 对象，并触发已注册的 agent/created 监听器 */
  function createAgent(sessionId = 'sess-test', { announce = true } = {}) {
    const agentReg = { tools: [], restrictions: [] };
    const agent = {
      session: { id: sessionId, ownEvents: () => [], snapshotEvents: () => [] },
      ctx: {
        tools: {
          get(name) { return agentReg.tools.find((def) => def.name === name); },
          getAll() { return [...agentReg.tools]; },
          register(def) {
            agentReg.tools.push(def);
            reg.tools.push(def);
            // 真实 tools 服务的 disposer 会把注册摘掉；fake 也照做，才能验证「先释放再注册」
            return () => {
              const i = agentReg.tools.indexOf(def);
              if (i >= 0) agentReg.tools.splice(i, 1);
              const j = reg.tools.indexOf(def);
              if (j >= 0) reg.tools.splice(j, 1);
            };
          },
          restrict({ deny }) {
            const restriction = { agent, deny: [...deny] };
            agentReg.restrictions.push(restriction);
            reg.restrictions.push(restriction);
            return () => {
              const i = agentReg.restrictions.indexOf(restriction); if (i >= 0) agentReg.restrictions.splice(i, 1);
              const j = reg.restrictions.indexOf(restriction); if (j >= 0) reg.restrictions.splice(j, 1);
            };
          },
        },
        effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {}; },
        inject(deps, cb) {
          if (!deps.includes('tools')) return { dispose() {} };
          const cleanup = cb(agent.ctx);
          return { dispose() { if (typeof cleanup === 'function') cleanup(); } };
        },
        systemPrompt: ctx.systemPrompt,
      },
    };
    liveAgents.push(agent);
    if (announce) for (const item of reg.events.filter((e) => e.evt === 'agent/created')) item.fn({ agent });
    return { agent, agentReg };
  }

  /** 用同一个 agent 再次触发 agent/created（模拟 resume / HMR 重载）。 */
  function reCreateAgent(agent) {
    for (const item of reg.events.filter((e) => e.evt === 'agent/created')) item.fn({ agent });
  }

  const emitter = (evt) => reg.events.filter((e) => e.evt === evt).map((e) => e.fn);

  function dispose() {
    for (const effect of [...reg.effects].reverse()) effect();
  }

  return { ctx, reg, createAgent, reCreateAgent, emitter, dispose };
}

module.exports = { makeFakeCtx };
