// Every user-facing string, kept out of the components so wording is reviewed
// in one place and can be translated later. Functions build sentences that
// contain persisted facts; they never carry placeholder values.

export const copy = {
  product: "Rushes · Documentary assistant editor",
  hero: "Prepare your documentary footage while you're away.",
  heroBody:
    "Give Rushes your outline and a Box folder of recordings. Get timecoded selects, source clips and a draft stringout ready for your next editing session.",
  startProduction: "Start a production",
  tryExample: "Try a live example",
  signIn: "Sign in to your editing desk",
  signOut: "Sign out",
  signInRefused: "This account can't sign in to this installation.",
  howItRuns:
    "Rushes works on your authorised footage inside a Fly.io Sprite. It transcribes with AssemblyAI, finds passages with Claude, and delivers files to your Box folder. If its worker stops, a replacement Sprite continues from the work already confirmed.",
  productions: "Productions",
  newProduction: "New production",
  emptyProductions: "No productions yet. Start with an outline and a folder of recordings.",
  title: "Title",
  sourceFolder: "Source folder ID in Box",
  sourceFolderHint: "Open the folder in Box; the number at the end of its address is its ID.",
  deliveryFolder: "Delivery folder ID in Box",
  deliveryFolderHint: "Use a separate folder. Rushes never writes next to your originals.",
  language: "Spoken language code",
  demoFolders:
    "The live example reads from the demo recordings folder and delivers to the demo delivery folder.",
  create: "Create production",
  brief: "Brief",
  briefHint:
    "Describe the story, chapter or scene you are preparing. Include what the footage needs to establish, not just keywords.",
  emptyBrief:
    "Add the scenes you want to cover. Rushes uses these to find relevant source passages.",
  addScene: "Add scene",
  sceneTitle: "Scene title",
  sceneObjective: "What this scene must establish",
  sceneDuration: "Target length (seconds)",
  sceneExcluded: "Topics to avoid (comma separated)",
  saveBrief: "Save brief",
  rights:
    "I have permission to process these recordings and send them to the configured transcription and model providers.",
  privacy:
    "Rushes sends audio to the configured transcription provider and transcript excerpts to the model. Original files are never changed by Rushes.",
  confirmRights: "Confirm permission",
  budget: "Spend limit for this run (USD)",
  prepare: "Prepare footage",
  watch:
    "Watch this folder for new footage. Rushes will prepare new recordings until the end date or budget limit.",
  startWatch: "Watch folder",
  stopWatch: "Stop watching",
  interrupt: "Interrupt the worker",
  interruptNote: "This test deliberately interrupts a worker; it is not a Fly.io outage.",
  activity: "Activity",
  emptyActivity: "Nothing has happened yet.",
  selects: "Selects",
  emptySelects: "No suggestions yet. They appear here as each scene is matched.",
  gap: "No suitable passage found for this scene. Review the source material or add another recording.",
  approve: "Approve select",
  reject: "Reject select",
  undo: "Return to proposed",
  checkContext: "Check context",
  deliveries: "Deliveries",
  emptyDeliveries: "No delivery yet.",
  openInBox: "Open delivery folder in Box",
  partialDelivery: "Some sources could not be processed; this delivery is marked partial.",
  closePage: "You can close this page. The agent keeps working.",
  offline:
    "Connection lost. The agent may still be working. Reconnecting to the latest confirmed state.",
  genericError: "We couldn't complete this step. Retry or open activity for details.",
  demoBanner: "Live example · public/authorised recordings only.",
  working: (confirmed: number, total: number) =>
    `${confirmed} of ${total} tasks confirmed. You can close this page.`,
  recovered: (generation: number) => `Continued on worker generation ${generation}.`,
  deliveryReady: (count: number) =>
    `Delivery verified. Your ${count} files are ready in Box. Review selections before the final edit.`,
} as const;

// Event types are stable machine codes; this is their human wording.
export const eventCopy: Record<string, (payload: Record<string, unknown>) => string> = {
  "job.queued": () => "Preparation queued.",
  "job.state": (p) => `Job ${String(p.state)}${p.code ? ` (${String(p.code)})` : ""}.`,
  "worker.provisioning": (p) => `Starting worker Sprite ${String(p.spriteName)}.`,
  "worker.ready": () => "Worker ready.",
  "worker.fenced": (p) =>
    `Worker ${String(p.spriteName)} fenced${p.fault === "induced" ? " (deliberate test)" : ""}; it can no longer write.`,
  "worker.heartbeat_stale": (p) =>
    `Worker ${String(p.spriteName)} stopped responding. Restoring confirmed work on a replacement Sprite.`,
  "worker.provision_failed": (p) => `A worker failed to start: ${String(p.reason)}`,
  "task.started": (p) =>
    `Started ${operationName(p.operation)}${Number(p.attempt) > 1 ? ` (attempt ${String(p.attempt)})` : ""}.`,
  "task.waiting": (p) => `Waiting for the provider to finish ${operationName(p.operation)}.`,
  "task.confirmed": (p) =>
    `Confirmed ${operationName(p.operation)}${p.adopted ? " (reused earlier work)" : ""}.`,
  "task.retry_scheduled": (p) =>
    `${operationName(p.operation)} failed (${String(p.code)}); retrying in ${Math.round(Number(p.delayMs) / 1000)}s.`,
  "task.failed": (p) => `${operationName(p.operation)} failed: ${String(p.code)}.`,
  "source.discovered": (p) => `Found ${String(p.name ?? "a recording")}.`,
  "source.changed": (p) => `${String(p.name)} has a new version.`,
  "watch.scanned": (p) =>
    p.files === undefined
      ? "Watch run started."
      : `Scanned the folder: ${String(p.files)} recordings, ${String(p.missing)} missing.`,
  "select.proposed": (p) =>
    `${String(p.proposed)} new select(s) proposed${Number(p.discarded) > 0 ? `; ${String(p.discarded)} unverifiable suggestion(s) discarded` : ""}.`,
  "scene.gap": () => "A scene has no suitable passage.",
  "delivery.committed": (p) =>
    `Delivery verified with ${String(p.artifacts)} files${p.partial ? " (partial)" : ""}.`,
};

const OPERATION_NAMES: Record<string, string> = {
  SCAN: "folder scan",
  INGEST: "reading a recording",
  TRANSCRIBE_CHUNK: "transcription",
  MERGE_TRANSCRIPT: "transcript assembly",
  TRANSCRIPTS_READY: "transcript check",
  MATCH_SCENE: "scene matching",
  RENDER_SELECT: "clip rendering",
  BUILD_DELIVERY: "delivery",
};

function operationName(operation: unknown): string {
  return OPERATION_NAMES[String(operation)] ?? "a step";
}
