import { Component, useEffect, useState } from "react";
import type { ComponentType, ReactNode } from "react";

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

type OverlayProps<P extends object> = {
  loader: () => Promise<{ default: ComponentType<P> }>;
  properties: P;
  loading: ReactNode;
  error: (retry: () => void) => ReactNode;
};

function LoadAttempt<P extends object>({
  loader,
  properties,
  loading,
  error,
  retry,
}: OverlayProps<P> & { retry: () => void }) {
  const [result, setResult] = useState<{
    content: ComponentType<P> | null;
    failed: boolean;
  }>({ content: null, failed: false });
  useEffect(() => {
    let active = true;
    void loader().then(
      ({ default: content }) => {
        if (active) setResult({ content, failed: false });
      },
      () => {
        if (active) setResult({ content: null, failed: true });
      },
    );
    return () => {
      active = false;
    };
  }, [loader]);

  if (result.failed) return error(retry);
  const Content = result.content;
  if (!Content) return loading;
  return (
    <LoadBoundary fallback={error(retry)}>
      <Content {...properties} />
    </LoadBoundary>
  );
}

/** Keep chunk failures and cold-load interaction inside the requested overlay. */
export function LazyOverlay<P extends object>(props: OverlayProps<P>) {
  const [attempt, setAttempt] = useState(0);
  return <LoadAttempt key={attempt} {...props} retry={() => setAttempt((value) => value + 1)} />;
}
