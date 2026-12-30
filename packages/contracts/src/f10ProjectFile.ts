import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  VM_SETUP_MAX_PATTERNS,
  VM_SETUP_PATTERN_MAX_LENGTH,
  VM_SETUP_SCRIPT_MAX_LENGTH,
  VmSetupPattern,
} from "./vm.ts";

/** The repository's own F10 Code options, at its root. */
export const F10_PROJECT_FILE_NAME = ".f10code.yaml";

export const F10_PROJECT_FILE_SCHEMA_URL = "https://f10code.app/schema/f10code.json";

const messageUnexpectedKey = "Unknown key";

/** In bytes. A pull request's branch chooses the file, so nothing larger is ever parsed. */
export const F10_PROJECT_FILE_MAX_SIZE = 128 * 1024;

const script = Schema.String.annotate({
  description:
    "Shell script that installs what the project's VM threads need. It runs with bash -e as root, so a command that fails fails the setup, with HOME=/home/agent, in a folder that has only the copied files. What it writes to that folder is dropped; everything else it changes, caches in the home folder included, is there in new threads.",
}).check(Schema.isNonEmpty(), Schema.isMaxLength(VM_SETUP_SCRIPT_MAX_LENGTH));

export const F10ProjectFile = Schema.Struct({
  $schema: Schema.optionalKey(
    Schema.String.annotate({
      description: `URL of the JSON Schema for this file, typically "${F10_PROJECT_FILE_SCHEMA_URL}".`,
    }),
  ),
  vmSetup: Schema.optionalKey(
    Schema.Struct({
      copy: Schema.optionalKey(
        Schema.Array(
          VmSetupPattern.annotate({
            description: `A path or pattern from the repository's root, at most ${VM_SETUP_PATTERN_MAX_LENGTH} characters: * stays in one folder, ** crosses folders, so packages/** is all of a folder. Quote one that starts with *.`,
          }),
        )
          .annotate({
            description:
              "The only files the script can read, copied from the commit a thread starts from. When one of them changes, the setup runs again. A file the commit doesn't have is left out.",
          })
          .check(Schema.isMaxLength(VM_SETUP_MAX_PATTERNS)),
      ),
      run: script.pipe(Schema.decodeTo(script, SchemaTransformation.trim())),
    }).annotate({
      messageUnexpectedKey,
      description:
        "Runs once in a VM of its own, and the project's new VM threads start with the result.",
    }),
  ),
}).annotate({
  messageUnexpectedKey,
  title: "F10 Code project file",
  description:
    "Checked-in project options for F10 Code (.f10code.yaml at the repository root). See https://f10code.app.",
});
export type F10ProjectFile = typeof F10ProjectFile.Type;
export type F10ProjectVmSetup = NonNullable<F10ProjectFile["vmSetup"]>;
