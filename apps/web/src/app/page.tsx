import Link from "next/link";
import { copy } from "@/copy";
import { env } from "@/server/env";

// The landing page reads the installation mode, which is runtime
// configuration, so it is rendered per request rather than at build time.
export const dynamic = "force-dynamic";

export default function Home() {
  const isDemo = env().APP_MODE === "demo";
  return (
    <main>
      <p className="muted">{copy.product}</p>
      <h1>{copy.hero}</h1>
      <p>{copy.heroBody}</p>
      <div className="row">
        <Link className="button" href={isDemo ? "/productions" : "/sign-in"}>
          {isDemo ? copy.tryExample : copy.signIn}
        </Link>
      </div>
      <h2>How it runs</h2>
      <p>{copy.howItRuns}</p>
    </main>
  );
}
