// Lightweight synchronous React runtime stub for testing BydelPrompt in Node without installing react.
export interface MockVNode {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
}

let hookIdx = 0;
let stateSlots: unknown[] = [];
let refSlots: { current: unknown }[] = [];
let pendingEffects: Array<() => void> = [];
let idSeq = 0;

export function resetMockReact(): void {
  hookIdx = 0;
  stateSlots = [];
  refSlots = [];
  pendingEffects = [];
  idSeq = 0;
}

export function renderWithMockReact<P>(Component: (props: P) => unknown, props: P): unknown {
  hookIdx = 0;
  pendingEffects = [];
  const tree = Component(props);
  for (const eff of pendingEffects) eff();
  pendingEffects = [];
  return tree;
}

export function createElement(
  type: unknown,
  props: Record<string, unknown> | null,
  ...children: unknown[]
): MockVNode {
  return {
    type,
    props: props ?? {},
    children: children.flat(),
  };
}

export function Fragment(props: { children?: unknown }): unknown {
  return props.children ?? null;
}

export function useState<S>(initial: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void] {
  const idx = hookIdx++;
  if (!(idx in stateSlots)) {
    stateSlots[idx] = typeof initial === "function" ? (initial as () => S)() : initial;
  }
  const setState = (next: S | ((prev: S) => S)) => {
    const prev = stateSlots[idx] as S;
    stateSlots[idx] = typeof next === "function" ? (next as (p: S) => S)(prev) : next;
  };
  return [stateSlots[idx] as S, setState];
}

export function useRef<T>(initial: T): { current: T } {
  const idx = hookIdx++;
  if (!(idx in refSlots)) {
    refSlots[idx] = { current: initial };
  }
  return refSlots[idx] as { current: T };
}

export function useEffect(effect: () => void | (() => void)): void {
  pendingEffects.push(() => {
    void effect();
  });
}

export function useId(): string {
  const idx = hookIdx++;
  if (!(idx in stateSlots)) {
    idSeq += 1;
    stateSlots[idx] = `:r${idSeq}:`;
  }
  return stateSlots[idx] as string;
}
