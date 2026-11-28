"use client";

// Keeps a server-rendered page current: listens to the production's event
// stream and refreshes the page data when a new event is persisted. The
// browser reconnects on its own; while it is disconnected the page says so.

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { copy } from "@/copy";

export function LiveRefresh({ productionId }: { productionId: string }) {
  const router = useRouter();
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const source = new EventSource(`/api/v1/productions/${productionId}/stream`);
    let pending: ReturnType<typeof setTimeout> | null = null;
    source.onmessage = () => {
      setOffline(false);
      pending ??= setTimeout(() => {
        pending = null;
        router.refresh();
      }, 500);
    };
    source.onopen = () => setOffline(false);
    source.onerror = () => setOffline(true);
    return () => {
      source.close();
      if (pending) clearTimeout(pending);
    };
  }, [productionId, router]);
  return (
    <p aria-live="polite" className="warning">
      {offline ? copy.offline : ""}
    </p>
  );
}
