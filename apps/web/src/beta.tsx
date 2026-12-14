import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import type { BentoClient } from "@bento/api-client";
import type { SwarmAccessState } from "@bento/core";

/**
 * Whether the user turned beta features on, from `/api/flags`. Hidden until
 * that answer arrives, so unfinished UI cannot flash.
 */
const BetaTestersContext = createContext<{ ready: boolean; enabled: boolean; set: (enabled: boolean) => void }>({
  ready: false,
  enabled: false,
  set: () => {},
});

/** Whether swarms open here. Not beta. "unavailable" is never read as allowed. */
export type SwarmFlag = SwarmAccessState;

interface SwarmFlagValue {
  state: SwarmFlag | null;
  joined: boolean;
  retry: () => void;
}

const SwarmFlagContext = createContext<SwarmFlagValue>({ state: null, joined: false, retry: () => {} });

export function FlagsProvider({
  client,
  userId,
  children,
}: {
  client: BentoClient;
  /** Refetch when the signed-in user changes. Local mode has none. */
  userId?: string | null;
  children: ReactNode;
}) {
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [swarm, setSwarm] = useState<{ state: SwarmFlag | null; joined: boolean }>({ state: null, joined: false });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setSwarm({ state: null, joined: false });
    void client
      .flags()
      .then((snapshot) => {
        if (cancelled) return;
        setEnabled(snapshot.betaTesters);
        setSwarm({ state: snapshot.swarms ?? "unavailable", joined: snapshot.swarmWaitlistJoined === true });
        setReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        setEnabled(false);
        setSwarm({ state: "unavailable", joined: false });
        setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [client, userId, attempt]);

  return (
    <BetaTestersContext.Provider value={{ ready, enabled, set: setEnabled }}>
      <SwarmFlagContext.Provider value={{ ...swarm, retry }}>{children}</SwarmFlagContext.Provider>
    </BetaTestersContext.Provider>
  );
}

/** Replaces the answer after the person changed their own switch. */
export function useSetBetaTesters(): (enabled: boolean) => void {
  return useContext(BetaTestersContext).set;
}

/** True only once the flag has resolved. False while loading. */
export function useBetaTesters(): boolean {
  const { ready, enabled } = useContext(BetaTestersContext);
  return ready && enabled;
}

export function useSwarmFlag(): SwarmFlagValue {
  return useContext(SwarmFlagContext);
}

export function BetaOnly({ children }: { children: ReactNode }) {
  if (!useBetaTesters()) return null;
  return children;
}

/** Supplies a resolved flag value without the server. */
export function BetaTestersScope({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return <BetaTestersContext.Provider value={{ ready: true, enabled, set: () => {} }}>{children}</BetaTestersContext.Provider>;
}
