/**
 * dsh-livingmemory-next · 浏览器侧最小类型声明。
 *
 * 这个包不装 React 类型：运行时 React 由宿主模块表经 `require('react')` 与
 * `require('react/jsx-runtime')` 提供，类型只需要够 tsc 编译通过。自写最小声明
 * 比引入 `@types/react` 更可控（后者会带进一整套 JSX 运行时约定与版本约束）。
 *
 * 约定：
 *   - JSX 只走 `react-jsx` 自动运行时（jsx / jsxs / Fragment 从
 *     `react/jsx-runtime` 解析），所以模块声明必须提供它，否则 TS2875。
 *   - JSX 命名空间挂在 `react/jsx-runtime` 上（TS 5.9 + jsxImportSource 的解析
 *     规则），`React.JSX.*` 刻意不声明 —— 声明两套会让 TS 在自动运行时与经典
 *     运行时之间二选一，报「cannot be used as a JSX component」。
 *   - Hook 必须真从 `react` 取（jsx-runtime 不导出 Hook），这里给最小签名。
 *   - 元素类型退化成 any：本文件的目标是「能编译」，不是「类型安全」。
 */

declare module 'react/jsx-runtime' {
  /** 渲染结果（不透明占位）。 */
  type Element = any;

  namespace JSX {
    type Element = any;
    interface ElementChildrenAttribute {
      children: {};
    }
    interface IntrinsicAttributes {
      key?: string | number | null;
    }
    interface IntrinsicClassAttributes<T> {
      ref?: any;
    }
    interface IntrinsicElements {
      [elemName: string]: any;
    }
  }

  function jsx(type: any, props: any, key?: any): any;
  function jsxs(type: any, props: any, key?: any): any;
  function jsxDEV(type: any, props: any, key?: any, isStatic?: boolean, source?: any, self?: any): any;
  const Fragment: any;
}

/**
 * `react` 的最小面：只声明本插件用到的 Hook。
 * 签名刻意宽松（any 兜底重载），避免在没有官方类型时与严格模式打架。
 */
declare module 'react' {
  /** 组件内的本地状态；setter 接受值或更新函数。 */
  function useState<T>(initial: T): [T, (next: T | ((prev: T) => T)) => void];
  function useState(initial: any): [any, (next: any) => void];
  /** 挂载/依赖变化后运行；可返回清理函数。 */
  function useEffect(effect: () => void | (() => void), deps?: readonly any[]): void;
  /** 依赖不变时复用同一个回调。 */
  function useCallback<T extends (...args: any[]) => any>(callback: T, deps: readonly any[]): T;
  /** 保存跨渲染但不触发渲染的可变引用。 */
  function useRef<T>(initial: T): { current: T };
}
