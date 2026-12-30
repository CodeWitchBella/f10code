const path = require("node:path");

const on = path.join(__dirname, "../../packages/client-runtime/testkit/directConnectionsOn.ts");

/** Metro for test harnesses, which pair a plain server directly. Development bundles only. */
module.exports = require("./metro.config.js").then((config) => {
  const { resolveRequest } = config.resolver;
  return {
    ...config,
    resolver: {
      ...config.resolver,
      resolveRequest: (context, moduleName, platform) => {
        if (!moduleName.endsWith("/directConnectionsSwitch.ts")) {
          return resolveRequest(context, moduleName, platform);
        }
        if (!context.dev) throw new Error("Direct connections stay off in release bundles.");
        return { type: "sourceFile", filePath: on };
      },
    },
  };
});
