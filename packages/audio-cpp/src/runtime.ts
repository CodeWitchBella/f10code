import { type MirroredFile, mirroredUrl } from "@t3tools/shared/distribution";

/** A release of github.com/pingdotgg/audio.cpp, whose `T3 release` workflow builds these libraries. */
export const AUDIO_CPP_VERSION = "t3-2026.11.30";

/** A file of an audio.cpp release, downloaded from dl.f10code.app's copy of it. */
const releaseFile = (release: string, filename: string, size: number, sha256: string) => {
  const upstream = `https://github.com/pingdotgg/audio.cpp/releases/download/${release}/${filename}`;
  return { filename, upstream, url: mirroredUrl({ upstream, sha256 }), size, sha256 };
};

export type AudioCppRuntime = MirroredFile & {
  readonly filename: string;
  readonly url: string;
  readonly size: number;
  readonly sha256: string;
  /** The real library file inside the archive, not a version symlink. */
  readonly library: string;
  /** The session backend the build accelerates; every build can also run on the CPU. */
  readonly backend: "metal" | "vulkan" | "cpu";
  /** The oldest glibc the build loads on, from the versions its symbols require. */
  readonly minimumGlibc?: string;
};

const runtime = (
  name: string,
  size: number,
  sha256: string,
  library: string,
  backend: AudioCppRuntime["backend"],
  minimumGlibc?: string,
): AudioCppRuntime => {
  return {
    ...releaseFile(AUDIO_CPP_VERSION, `audio-${AUDIO_CPP_VERSION}-lib-${name}`, size, sha256),
    library,
    backend,
    ...(minimumGlibc ? { minimumGlibc } : {}),
  };
};

// Linux and Windows load Vulkan as a plugin and otherwise run on the CPU. Intel Macs build
// without Metal, as upstream's do.
export const AUDIO_CPP_RUNTIMES: Readonly<Record<string, AudioCppRuntime>> = {
  "darwin-arm64": runtime(
    "macos-arm64-metal.tar.gz",
    16_899_419,
    "0951913d94916b74bae1d192bfd1a5abf88cff6bf28eec00fd20116c1e26ae08",
    "libs/libaudiocpp.0.1.0.dylib",
    "metal",
  ),
  "darwin-x64": runtime(
    "macos-x64-cpu.tar.gz",
    18_015_764,
    "90a2ce0cbd12fc5beeaf418a020b6a7aa97165f780c4052484b10a139c0f43f3",
    "libs/libaudiocpp.0.1.0.dylib",
    "cpu",
  ),
  "linux-x64": runtime(
    "linux-x64-vulkan.tar.gz",
    49_079_881,
    "9d692b5b190dc7da6cb7fbc01bbe9dea1c874e288751a91d392aebb11e3d109a",
    "libs/libaudiocpp.so.0.1.0",
    "vulkan",
    "2.28",
  ),
  "linux-arm64": runtime(
    "linux-arm64-vulkan.tar.gz",
    42_474_999,
    "0abd626817ef0bfed1496f27d0544053427e9168dc531d1d6a6813112fafa12c",
    "libs/libaudiocpp.so.0.1.0",
    "vulkan",
    "2.28",
  ),
  "win32-arm64": runtime(
    "windows-arm64-vulkan.zip",
    36_353_028,
    "45786c59126358fa3d7539f27857585dde5d6ba1f94339e77e6742abe9a83c1e",
    "libs/audiocpp.dll",
    "vulkan",
  ),
  "win32-x64": runtime(
    "windows-x64-vulkan.zip",
    36_031_915,
    "c6f7e023d869d4d353bb7f42b7086ceda778ed5259adb1caccb723aa03a293ff",
    "libs/audiocpp.dll",
    "vulkan",
  ),
};

/** eSpeak-ng's phoneme tables and dictionaries, for Kokoro, Piper, Kitten TTS, and Inflect. */
export const AUDIO_CPP_ESPEAK_DATA = releaseFile(
  AUDIO_CPP_VERSION,
  `audio-${AUDIO_CPP_VERSION}-espeak-ng-data.bin`,
  18_383_744,
  "aff34e02fb5c437fe6d8c08ca20b1b1ee2899c40f575e7869681f4244c9fa135",
);

/** The release with the LibriTTS-R recordings (CC BY 4.0) that some models imitate. */
export const AUDIO_CPP_VOICE_CLIP_RELEASE = "t3-2026.11.17";
const voiceClip = (id: string, size: number, sha256: string) =>
  releaseFile(
    AUDIO_CPP_VOICE_CLIP_RELEASE,
    `audio-${AUDIO_CPP_VOICE_CLIP_RELEASE}-voice-${id}.wav`,
    size,
    sha256,
  );
export const AUDIO_CPP_VOICE_CLIPS = {
  "female-1": voiceClip(
    "female-1",
    339_918,
    "f7dd6a3e1bb24b54c47aab237c88d9eb7d883c4c6ae4d3f8a1e64b1bbbc33392",
  ),
  "male-1": voiceClip(
    "male-1",
    403_278,
    "aeb2b5c256c2511ee25a3d6f4a01f6a0f91bb9d31bb2f836bd49c11f69582432",
  ),
  "female-2": voiceClip(
    "female-2",
    443_598,
    "5943b56b205a11fbf7118cb044554633ef915f7f823c271a2bb6cc769443ed80",
  ),
  "male-2": voiceClip(
    "male-2",
    391_758,
    "0c4e4efa6120dfa1391e968e8fe63207d3499159bf8bc523aa98a259f07ab884",
  ),
};

export const audioCppRuntime = (platform: string, architecture: string) =>
  AUDIO_CPP_RUNTIMES[`${platform}-${architecture}`];
