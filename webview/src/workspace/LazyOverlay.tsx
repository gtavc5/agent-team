import { Component, useEffect, useState } from "react";
import type { ComponentType, Key, ReactNode } from "react";

class LoadBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

type Loader<P extends object> = () => Promise<{ default: ComponentType<P> }>;

type OverlayProps<P extends object> = {
  loader: Loader<P>;
  contentKey?: Key;
  properties: P;
  loading: ReactNode;
  // Replacing the native input mid-composition would interrupt the IME.
  holdLoading?: boolean;
  error: (retry: () => void) => ReactNode;
};

// Keep resolved components warm per loader so reopening or switching targets
// renders synchronously without flashing the cold-load fallback again.
const resolvedModules = new WeakMap<Loader<never>, ComponentType<never>>();

function cachedModule<P extends object>(loader: Loader<P>): ComponentType<P> | null {
  return (resolvedModules.get(loader as Loader<never>) as ComponentType<P> | undefined) ?? null;
}

function cacheModule<P extends object>(loader: Loader<P>, content: ComponentType<P>): void {
  resolvedModules.set(loader as Loader<never>, content as ComponentType<never>);
}

function LoadAttempt<P extends object>({
  loader,
  contentKey,
  properties,
  loading,
  holdLoading,
  error,
  retry,
}: OverlayProps<P> & { retry: () => void }) {
  const [result, setResult] = useState<{
    loader: Loader<P>;
    content: ComponentType<P> | null;
    failed: boolean;
  }>(() => ({ loader, content: cachedModule(loader), failed: false }));

  const cached = cachedModule(loader);
  const current = result.loader === loader ? result : { loader, content: cached, failed: false };

  useEffect(() => {
    const resolved = cachedModule(loader);
    if (resolved) {
      setResult((prev) =>
        prev.loader === loader && prev.content === resolved && !prev.failed
          ? prev
          : { loader, content: resolved, failed: false },
      );
      return;
    }
    let active = true;
    void loader().then(
      ({ default: content }) => {
        cacheModule(loader, content);
        if (active) setResult({ loader, content, failed: false });
      },
      () => {
        if (active) setResult({ loader, content: null, failed: true });
      },
    );
    return () => {
      active = false;
    };
  }, [loader]);

  if (holdLoading) return loading;
  if (current.failed) return error(retry);
  const Content = current.content;
  if (!Content) return loading;
  return (
    <LoadBoundary key={contentKey} fallback={error(retry)}>
      <Content {...properties} />
    </LoadBoundary>
  );
}

/** Keep chunk failures and cold-load interaction inside the requested overlay. */
export function LazyOverlay<P extends object>(props: OverlayProps<P>) {
  const [attempt, setAttempt] = useState(0);
  return <LoadAttempt key={attempt} {...props} retry={() => setAttempt((value) => value + 1)} />;
}
