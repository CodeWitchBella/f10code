import * as Schema from "effect/Schema";

export class ServerCliCommandExitError extends Schema.TaggedError<ServerCliCommandExitError>()(
  "ServerCliCommandExitError",
  {
    command: Schema.String,
    args: Schema.Array(Schema.String),
    cwd: Schema.optional(Schema.String),
    exitCode: Schema.Int,
  },
) {
  override get message(): string {
    return `Command exited with non-zero exit code (${this.exitCode})`;
  }
}

export class ServerCliDevelopmentIconSourceMissingError extends Schema.TaggedError<ServerCliDevelopmentIconSourceMissingError>()(
  "ServerCliDevelopmentIconSourceMissingError",
  {
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Missing development icon source: ${this.sourcePath}`;
  }
}

export class ServerCliDevelopmentIconTargetMissingError extends Schema.TaggedError<ServerCliDevelopmentIconTargetMissingError>()(
  "ServerCliDevelopmentIconTargetMissingError",
  {
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Missing development icon target: ${this.targetPath}. Build web first.`;
  }
}

export class ServerCliBuildAssetMissingError extends Schema.TaggedError<ServerCliBuildAssetMissingError>()(
  "ServerCliBuildAssetMissingError",
  {
    assetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Missing build asset: ${this.assetPath}. Run the build subcommand first.`;
  }
}

export class ServerCliExecutableImportError extends Schema.TaggedError<ServerCliExecutableImportError>()(
  "ServerCliExecutableImportError",
  {
    bundlePath: Schema.String,
    specifiers: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `${this.bundlePath} imports file-backed packages that a single-executable cannot resolve: ${this.specifiers.join(", ")}. Load them through createRequire instead.`;
  }
}

export class ServerCliBootstrapTooLargeError extends Schema.TaggedError<ServerCliBootstrapTooLargeError>()(
  "ServerCliBootstrapTooLargeError",
  {
    bootstrapPath: Schema.String,
    bytes: Schema.Number,
  },
) {
  override get message(): string {
    return `${this.bootstrapPath} is ${this.bytes} bytes. The CLI was bundled into the executable bootstrap; keep ./binMain.ts external.`;
  }
}

export class ServerCliVmReplayBundledError extends Schema.TaggedError<ServerCliVmReplayBundledError>()(
  "ServerCliVmReplayBundledError",
  { bundlePath: Schema.String, sourcePath: Schema.String },
) {
  override get message(): string {
    return `${this.bundlePath} holds the VM replay from ${this.sourcePath}, which only dev servers run from source may have. Check __F10_SERVER_BUNDLE__ in apps/server/vite.config.ts.`;
  }
}

export class ServerCliVmReplayTextMissingError extends Schema.TaggedError<ServerCliVmReplayTextMissingError>()(
  "ServerCliVmReplayTextMissingError",
  { sourcePath: Schema.String, text: Schema.String },
) {
  override get message(): string {
    return `${this.sourcePath} no longer holds "${this.text}", so the bundle check would miss it. Update VM_REPLAY_TEXT in apps/server/scripts/cli.ts.`;
  }
}

export class ServerCliVmProxyMissingError extends Schema.TaggedError<ServerCliVmProxyMissingError>()(
  "ServerCliVmProxyMissingError",
  { files: Schema.Number, text: Schema.String },
) {
  override get message(): string {
    return `None of the ${this.files} bundled files holds "${this.text}" from the VM proxy, so the VM replay check read the wrong files. Update assertNoVmReplay's callers in apps/server/scripts/cli.ts.`;
  }
}
