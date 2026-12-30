declare module 'virtual:extra-harness-css' {
  const cssText: string;
  export default cssText;
}

declare module 'react' {
  export interface ReactElement<P = unknown> {
    readonly type: unknown;
    readonly props: P;
    readonly key: string | null;
  }

  export type ReactNode = ReactElement | string | number | boolean | null | undefined;

  export interface RefObject<T> {
    current: T;
  }

  export function useRef<T>(initialValue: T): RefObject<T>;
  export function useState<T>(
    initialState: T | (() => T),
  ): [T, (value: T | ((prev: T) => T)) => void];
  export function useEffect(
    effect: () => void | (() => void),
    deps?: readonly unknown[],
  ): void;
  export function createElement(
    type: () => ReactElement | null,
    props?: Record<string, never> | null,
    ...children: ReactNode[]
  ): ReactElement;
  export function createElement<P>(
    type: (props: P) => ReactElement | null,
    props: P,
    ...children: ReactNode[]
  ): ReactElement<P>;
  export function createElement(
    type: string,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactElement<Record<string, unknown>>;
}
