declare module "react" {
  export type Key = string | number | bigint;
  export type ReactNode =
    | ReactElement
    | string
    | number
    | bigint
    | Iterable<ReactNode>
    | boolean
    | null
    | undefined;

  export interface ReactElement<P = unknown> {
    type: string | ((props: P) => ReactNode);
    props: P;
    key: string | null;
  }

  export type CSSProperties = Record<string, string | number | undefined>;

  export interface SyntheticEvent<T = Element> {
    currentTarget: T;
    target: EventTarget;
    preventDefault(): void;
    stopPropagation(): void;
  }

  export interface FormEvent<T = HTMLFormElement> extends SyntheticEvent<T> {}
  export interface ChangeEvent<T = HTMLInputElement> extends SyntheticEvent<T> {
    target: EventTarget & T;
  }
  export interface KeyboardEvent<T = Element> extends SyntheticEvent<T> {
    key: string;
  }

  export interface MutableRefObject<T> {
    current: T;
  }

  export function createElement(
    type: string | ((props: Record<string, unknown>) => ReactNode),
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactElement;

  export function Fragment(props: { children?: ReactNode }): ReactNode;
  export function useState<S>(initialState: S | (() => S)): [S, (value: S | ((prev: S) => S)) => void];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useRef<T>(initialValue: T): MutableRefObject<T>;
  export function useId(): string;
}
