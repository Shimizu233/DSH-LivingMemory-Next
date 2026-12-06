'use strict';
/**
 * 会话级记忆模式。
 *
 * 状态真相是 DSH 会话日志里的 `/livingmemory` command/run 事件：
 * 插件只投影它，不另建全局开关，也不在切换时注册/卸载插件。
 */

export type SessionMode = 'enabled' | 'inject-only' | 'disabled';

export const SESSION_MODE_COMMAND = 'livingmemory';
export const SESSION_MODE_PROJECTION_KEY = 'livingmemoryMode';
export const DEFAULT_SESSION_MODE: SessionMode = 'enabled';

const MODE_VALUES: readonly SessionMode[] = ['enabled', 'inject-only', 'disabled'];

/** 接受 UI 的固定值与斜杠命令短别名；无法识别时返回 null。 */
export function normalizeSessionMode(value: unknown): SessionMode | null {
  const raw = String(value ?? '').trim().toLowerCase();
  if (['enabled', 'enable', 'on', 'full', 'true', '1', '启用', '全开'].includes(raw)) return 'enabled';
  if (['inject-only', 'inject', 'readonly', 'read-only', 'read', '仅注入', '只读'].includes(raw)) return 'inject-only';
  if (['disabled', 'disable', 'off', 'false', '0', '禁用', '关闭'].includes(raw)) return 'disabled';
  return null;
}

export type SessionModeCommand =
  | { kind: 'status' }
  | { kind: 'set'; mode: SessionMode }
  | { kind: 'invalid' };

export function parseSessionModeCommand(rawInput: unknown): SessionModeCommand {
  const raw = String(rawInput ?? '').trim();
  if (!raw || raw === 'status' || raw === '?') return { kind: 'status' };
  const mode = normalizeSessionMode(raw);
  return mode ? { kind: 'set', mode } : { kind: 'invalid' };
}

export function sessionModeCapabilities(mode: SessionMode) {
  return {
    read: mode !== 'disabled',
    inject: mode !== 'disabled',
    write: mode === 'enabled',
    capture: mode === 'enabled',
    autoExtract: mode === 'enabled',
  } as const;
}

/** 折叠一份会话日志；未写过模式命令的会话保持默认启用。 */
export function sessionModeFromEvents(events: readonly any[]): SessionMode {
  let mode = DEFAULT_SESSION_MODE;
  for (const event of events || []) {
    if (event?.type !== 'command/run' || event?.data?.name !== SESSION_MODE_COMMAND) continue;
    const parsed = parseSessionModeCommand(event?.data?.args);
    if (parsed.kind === 'set') mode = parsed.mode;
  }
  return mode;
}

function modeStateSchema(name: string) {
  return {
    parse(value: unknown) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${name} must be an object`);
      }
      const mode = (value as { mode?: unknown }).mode;
      if (typeof mode !== 'string' || !MODE_VALUES.includes(mode as SessionMode)) {
        throw new TypeError(`${name}.mode is invalid`);
      }
      return { mode: mode as SessionMode };
    },
  };
}

/** Host 注册一次，Client 的 useProjection('livingmemoryMode') 即可订阅当前会话。 */
export function createSessionModeProjection() {
  const stateSchema = modeStateSchema('livingmemory mode state');
  const viewSchema = modeStateSchema('livingmemory mode view');
  return {
    key: SESSION_MODE_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema,
    init: () => ({ mode: DEFAULT_SESSION_MODE }),
    apply(state: { mode: SessionMode }, event: any) {
      if (event?.type !== 'command/run' || event?.data?.name !== SESSION_MODE_COMMAND) return state;
      const parsed = parseSessionModeCommand(event?.data?.args);
      if (parsed.kind !== 'set' || parsed.mode === state.mode) return state;
      return { mode: parsed.mode };
    },
    wire: {
      viewSchema,
      view: (state: { mode: SessionMode }) => ({ mode: state.mode }),
      summary: false,
    },
  };
}
