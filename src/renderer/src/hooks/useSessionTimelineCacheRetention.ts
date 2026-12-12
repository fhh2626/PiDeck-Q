import { useSetAtom } from "jotai";
import { useLayoutEffect } from "react";
import { setSessionTimelineMountedAtom } from "../atoms/session-message-cache-retention";

/** Keep this mounted timeline's message cache alive, regardless of which pane has focus. */
export function useSessionTimelineCacheRetention(sessionId: string) {
  const setMounted = useSetAtom(setSessionTimelineMountedAtom);
  useLayoutEffect(() => {
    setMounted({ sessionId, mounted: true });
    return () => setMounted({ sessionId, mounted: false });
  }, [sessionId, setMounted]);
}
