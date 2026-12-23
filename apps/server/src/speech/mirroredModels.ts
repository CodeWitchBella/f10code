import { type MirroredFile, mirroredUrl } from "@t3tools/shared/distribution";

const APACHE_2 = "https://www.apache.org/licenses/LICENSE-2.0.txt";

/** Hex's cleanup tagger 3 (MIT code; weights fine-tuned from ModernBERT-base, Apache-2.0). */
export const CLEANUP_TAGGER_ARCHIVE = {
  upstream:
    "https://github.com/anomalyco/hex/releases/download/model-cleanup-tagger-3/HexCleanupTagger-3-onnx.zip",
  sha256: "e8e468e3e36b45a0c62f6aab136a49ecb0de451e43690f02bffe5303140c42ce",
  licenses: [
    "https://raw.githubusercontent.com/anomalyco/hex/model-cleanup-tagger-3/LICENSE",
    APACHE_2,
  ],
} satisfies MirroredFile;

/**
 * The recommended speech models, and the silence detector every transcription model needs. Each was
 * added after reading its license, so a model upstream newly recommends stays on Hugging Face, and
 * the app says so, until someone adds it here.
 */
export const MIRRORED_SPEECH_MODELS: ReadonlyArray<MirroredFile> = [
  {
    sha256: "4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795",
    upstream:
      "https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf/resolve/7e948f21b7bdbac698d3318db9d350f1096f3b6c/parakeet-unified-en-0.6b-Q8_0.gguf",
    licenses: [
      "https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf/resolve/843b1b175ace04f5a89d379c79e2518c0d065b25/LICENSE",
      "https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf/resolve/843b1b175ace04f5a89d379c79e2518c0d065b25/NOTICE",
    ],
  },
  {
    sha256: "b94545b313b3223fda7b2857a52681da813935c2127643d1e9ff0c23d988089c",
    upstream:
      "https://huggingface.co/handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf/resolve/6d44e540bc31b0de1dbe174a3cea87f53a7f22fb/nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf",
    licenses: [
      "https://huggingface.co/handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf/resolve/53ce288f69326b415aeef030cfcb02a08a8096dd/LICENSE",
      "https://huggingface.co/handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf/resolve/53ce288f69326b415aeef030cfcb02a08a8096dd/NOTICE",
    ],
  },
  {
    sha256: "f942ab746040b531a29ab78ca3afc8dc9564efd8e4c942b5541e53644be9c408",
    upstream:
      "https://huggingface.co/handy-computer/canary-180m-flash-gguf/resolve/46b86384d1db59108d6e060a0fc00924cb58499f/canary-180m-flash-Q8_0.gguf",
    licenses: [
      "https://huggingface.co/handy-computer/canary-180m-flash-gguf/resolve/8b01fc77ac169a0a05c5c0332bbfe54acf65c26f/LICENSE",
      "https://huggingface.co/handy-computer/canary-180m-flash-gguf/resolve/8b01fc77ac169a0a05c5c0332bbfe54acf65c26f/NOTICE",
    ],
  },
  {
    sha256: "931916663432fd895423a4291a8400221802b288967ca2d435fc5e3141c9e71e",
    upstream:
      "https://huggingface.co/handy-computer/cohere-transcribe-03-2026-gguf/resolve/dfa4adebb64f3076b7b6b90b721275cc069cb421/cohere-transcribe-03-2026-Q8_0.gguf",
    licenses: [
      "https://huggingface.co/handy-computer/cohere-transcribe-03-2026-gguf/resolve/7353b6040bdc1be9e5a3823d99d5fe12afe88264/LICENSE",
      "https://huggingface.co/handy-computer/cohere-transcribe-03-2026-gguf/resolve/7353b6040bdc1be9e5a3823d99d5fe12afe88264/NOTICE",
    ],
  },
  {
    sha256: "09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf",
    upstream:
      "https://huggingface.co/handy-computer/whisper-medium-gguf/resolve/ec78f06fded51aa82cde751678b78f76f78c8b7f/whisper-medium-Q8_0.gguf",
    licenses: [
      "https://huggingface.co/handy-computer/whisper-medium-gguf/resolve/60cfb00405a9a5bb85ee347ef93b68df7a311dc5/LICENSE",
      "https://huggingface.co/handy-computer/whisper-medium-gguf/resolve/60cfb00405a9a5bb85ee347ef93b68df7a311dc5/NOTICE",
    ],
  },
  {
    sha256: "0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6",
    upstream:
      "https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/97bbd75179f535e4708bccdf61e9278b8b60dfc7/silero-vad-v6.2-F32.gguf",
    licenses: [
      "https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/a9b2d61c20ae4ddf3644edb34969e8185a485448/LICENSE",
      "https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/a9b2d61c20ae4ddf3644edb34969e8185a485448/NOTICE",
    ],
  },
  {
    sha256: "9a4ca6176460cdc8c7845b804c0bbe85a4791ee3ffff568a3fdadbb708c63f47",
    upstream:
      "https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/dac3915042a8ddfbb79f87b108214fda57e4b753/Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf",
    licenses: [APACHE_2],
  },
  {
    sha256: "c8ac3f94b6e73f137c0e7ecc9270bc8faec7a476ff799b87e48844d1d0987ac3",
    upstream:
      "https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/dac3915042a8ddfbb79f87b108214fda57e4b753/Qwen3-TTS-12Hz-1.7B-CustomVoice-GGUF/qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf",
    licenses: [APACHE_2],
  },
  {
    sha256: "c7d0e6c9485a25ae1f6a4c0796f0023230a0051c44cbd2bd05d73770f2cce637",
    upstream:
      "https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/dac3915042a8ddfbb79f87b108214fda57e4b753/Qwen3-TTS-12Hz-0.6B-Base-GGUF/qwen3-tts-12hz-0.6b-base-q8_0.gguf",
    licenses: [APACHE_2],
  },
];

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
