import { useCallback, useEffect, useRef, useState } from "react";
import { getGithubAccountStatus, getGithubConnection } from "./api";

// A failed read means unknown availability. Only an authoritative response
// or an explicit user action may change the last known connection.
export function useConnectionStatus<T>(read: () => Promise<T>, key = "account") {
  const seq = useRef(0);
  const [snapshot, save] = useState<{key:string; value:T | null; error:boolean}>({key,value:null,error:false});
  const refresh = useCallback(async () => {
    const request = ++seq.current;
    try {
      const value = await read();
      if (request === seq.current) save({key,value,error:false});
    } catch {
      if (request === seq.current) save(prev => ({key,value:prev.key === key ? prev.value : null,error:true}));
    }
  }, [read,key]);
  const set = useCallback((value:T) => {
    ++seq.current;
    save({key,value,error:false});
  }, [key]);
  useEffect(() => {
    void refresh();
    const visible = () => { if (!document.hidden) void refresh(); };
    window.addEventListener("focus",visible);
    window.addEventListener("online",visible);
    document.addEventListener("visibilitychange",visible);
    return () => {
      ++seq.current;
      window.removeEventListener("focus",visible);
      window.removeEventListener("online",visible);
      document.removeEventListener("visibilitychange",visible);
    };
  }, [refresh]);
  return {value:snapshot.key === key ? snapshot.value : null, error:snapshot.key === key && snapshot.error, refresh, set};
}

export function useGithubAccountStatus() {
  return useConnectionStatus(getGithubAccountStatus);
}
export function useProjectGithubStatus(projectId?: string) {
  const read = useCallback(async () => projectId ? getGithubConnection(projectId) : null,[projectId]);
  return useConnectionStatus(read,projectId ?? "");
}
