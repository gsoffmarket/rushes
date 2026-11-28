import { formatElapsed } from "@rushes/media/timecode";
import Link from "next/link";
import type { ReactNode } from "react";
import { copy } from "@/copy";

export function Shell({
  productionId,
  current,
  title,
  isDemo,
  children,
}: {
  productionId?: string;
  current: string;
  title?: string;
  isDemo: boolean;
  children: ReactNode;
}) {
  const links = productionId
    ? [
        ["Desk", `/productions/${productionId}`],
        [copy.brief, `/productions/${productionId}/brief`],
        [copy.selects, `/productions/${productionId}/selects`],
        [copy.deliveries, `/productions/${productionId}/deliveries`],
      ]
    : [];
  return (
    <>
      {isDemo ? <div className="banner">{copy.demoBanner}</div> : null}
      <div className="shell">
        <aside className="sidebar">
          <div className="brand">Rushes</div>
          <nav aria-label="Main">
            <Link
              href="/productions"
              aria-current={current === "/productions" ? "page" : undefined}
            >
              {copy.productions}
            </Link>
            {links.map(([label, href]) => (
              <Link
                key={href}
                href={href ?? "/"}
                aria-current={current === href ? "page" : undefined}
              >
                {label}
              </Link>
            ))}
          </nav>
        </aside>
        <main id="content">
          {title ? <h1>{title}</h1> : null}
          {children}
        </main>
      </div>
    </>
  );
}

export function Timecode({ us }: { us: number }) {
  return <time className="media">{formatElapsed(us)}</time>;
}
