import { mirroredUrl } from "@t3tools/shared/distribution";

import { MIRRORED_SPEECH_MODELS } from "./mirroredModels.ts";

const mirrored = new Map(MIRRORED_SPEECH_MODELS.map((file) => [file.sha256, file]));

type ModelSource = {
  readonly id: string;
  readonly revision: string;
  readonly filename: string;
  readonly sha256: string;
  readonly url?: string;
};

const HUGGING_FACE = "https://huggingface.co/";

export const modelDownloadUrl = (model: ModelSource): string => {
  const file = mirrored.get(model.sha256);
  return file
    ? mirroredUrl(file)
    : (model.url ?? `${HUGGING_FACE}${model.id}/resolve/${model.revision}/${model.filename}`);
};

/** Who else sees a download of `files`, for clients to name before it starts. */
export const modelDownloadSource = (files: ReadonlyArray<ModelSource>): string | undefined =>
  files.some((file) => modelDownloadUrl(file).startsWith(HUGGING_FACE))
    ? "Hugging Face"
    : undefined;
