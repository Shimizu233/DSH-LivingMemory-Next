/**
 * 外部依赖的最小类型声明。
 *
 * 只补充本仓库实际用到的那几个成员，避免为了两个可选/延迟加载的依赖
 * 把整包的类型（或 @types）拖进来。
 *
 * - `@node-rs/jieba`：包内自带 index.d.ts，这里的声明只在它解析不到时兜底
 *   （打包/裁剪 node_modules 后跑 tsc 的场景），因此与官方声明保持兼容。
 * - `@deepseek-ai/dsh-llm`：DSH 宿主提供的运行时模块，本仓库以 try/catch 方式
 *   惰性 require（拿不到就退化为普通对象），所以只需声明用到的那个工厂函数。
 *   导出整体放宽，方便宿主不同版本注入不同形状。
 */

declare module '@node-rs/jieba' {
  /** 分词器实例（与官方声明一致，只列本仓库用到的成员）。 */
  export class Jieba {
    constructor();
    /** 用预编译词典建实例。 */
    static withDict(dict: Uint8Array): Jieba;
    /** 分词；hmm 为真时启用 HMM 发现未登录词。 */
    cut(sentence: string | Uint8Array, hmm?: boolean | null): string[];
  }
}

declare module '@node-rs/jieba/dict' {
  /** 预编译的默认词典。 */
  export const dict: Uint8Array;
  /** 预编译的 IDF 权重表。 */
  export const idf: Uint8Array;
}

declare module '@deepseek-ai/dsh-llm' {
  /** 构造一条 DSH user 消息（宿主实现；本仓库只用这一项）。 */
  export function createUserMessage(input: any): any;

  /** 其余导出一律放宽为 any，兼容宿主侧不同版本。 */
  const _default: any;
  export default _default;
}