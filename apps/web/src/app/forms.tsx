"use client";

// Client forms: they need useActionState for pending and error feedback.
// Errors are announced through an aria-live region, not only shown.

import { useActionState } from "react";
import { copy } from "@/copy";
import type { ActionState } from "./actions";

type Action = (state: ActionState, form: FormData) => Promise<ActionState>;

function Feedback({ state }: { state: ActionState }) {
  return (
    <p aria-live="polite" className="error">
      {state.error ?? ""}
    </p>
  );
}

export function NewProductionForm({
  action,
  fixedFolders,
}: {
  action: Action;
  fixedFolders: boolean;
}) {
  const [state, submit, pending] = useActionState(action, { error: null });
  return (
    <form action={submit} className="panel">
      <label>
        {copy.title}
        <input name="title" required maxLength={200} />
      </label>
      {fixedFolders ? <p className="muted">{copy.demoFolders}</p> : null}
      {fixedFolders ? null : (
        <>
          <label>
            {copy.sourceFolder}
            <span className="muted">{copy.sourceFolderHint}</span>
            <input name="sourceRootId" required inputMode="numeric" pattern="\d{1,32}" />
          </label>
          <label>
            {copy.deliveryFolder}
            <span className="muted">{copy.deliveryFolderHint}</span>
            <input name="outputRootId" required inputMode="numeric" pattern="\d{1,32}" />
          </label>
        </>
      )}
      <label>
        {copy.language}
        <input name="language" defaultValue="en" pattern="[a-z]{2,3}(-[A-Z]{2})?" />
      </label>
      <button type="submit" disabled={pending}>
        {copy.create}
      </button>
      <Feedback state={state} />
    </form>
  );
}

export interface SceneDraft {
  readonly stableSceneId: string;
  readonly title: string;
  readonly objective: string;
  readonly durationSeconds: number;
  readonly excluded: string;
}

const EMPTY_SCENES = 3;

export function BriefForm({
  action,
  rawText,
  scenes,
}: {
  action: Action;
  rawText: string;
  scenes: readonly SceneDraft[];
}) {
  const [state, submit, pending] = useActionState(action, { error: null });
  const rows = [
    ...scenes,
    ...Array.from({ length: EMPTY_SCENES }, () => ({
      stableSceneId: "",
      title: "",
      objective: "",
      durationSeconds: 30,
      excluded: "",
    })),
  ];
  return (
    <form action={submit}>
      <label>
        {copy.brief}
        <span className="muted">{copy.briefHint}</span>
        <textarea name="rawText" required defaultValue={rawText} maxLength={65536} />
      </label>
      {rows.map((scene, index) => (
        <fieldset key={scene.stableSceneId || `new-${index}`} className="panel">
          <legend>Scene {index + 1}</legend>
          <input type="hidden" name="sceneStableId" value={scene.stableSceneId} />
          <label>
            {copy.sceneTitle}
            <input name="sceneTitle" defaultValue={scene.title} maxLength={120} />
          </label>
          <label>
            {copy.sceneObjective}
            <textarea
              name="sceneObjective"
              defaultValue={scene.objective}
              maxLength={600}
              rows={3}
            />
          </label>
          <div className="grid">
            <label>
              {copy.sceneDuration}
              <input
                name="sceneDuration"
                type="number"
                min={5}
                max={1800}
                defaultValue={scene.durationSeconds}
              />
            </label>
            <label>
              {copy.sceneExcluded}
              <input name="sceneExcluded" defaultValue={scene.excluded} />
            </label>
          </div>
        </fieldset>
      ))}
      <button type="submit" disabled={pending}>
        {copy.saveBrief}
      </button>
      <Feedback state={state} />
    </form>
  );
}

export function PrepareForm({ action, maxUsd }: { action: Action; maxUsd: string }) {
  const [state, submit, pending] = useActionState(action, { error: null });
  return (
    <form action={submit} className="row">
      <label>
        {copy.budget}
        <input
          name="budget"
          type="number"
          step="0.01"
          min="0.10"
          max={maxUsd}
          defaultValue={maxUsd}
        />
      </label>
      <button type="submit" disabled={pending}>
        {copy.prepare}
      </button>
      <Feedback state={state} />
    </form>
  );
}
