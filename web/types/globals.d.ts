declare const __GRAPH_3D_WORKER_SOURCE__: string;
declare function importScripts(...urls: string[]): void;

interface Window {
  [key: string]: any;
  t(key: string, ...args: unknown[]): string;
  i18n?: Record<string, unknown>;
  __LIVINGMEMORY_API_BASE__?: string;
  GraphShared?: any;
  GraphTopology?: any;
  GraphLayoutCore?: any;
  GraphUI?: any;
  AstrBotPluginView?: unknown;
  AstrBotPluginPage?: unknown;
}

declare const GraphShared: any;
declare const GraphTopology: any;
declare const GraphLayoutCore: any;
declare const GraphUI: any;
declare const GraphRenderer: any;
declare const GraphInteraction: any;
declare const THREE: any;
