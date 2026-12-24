import { afterEach, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function configure(command: "build" | "serve", env: Record<string, string>) {
  vi.stubEnv("T3CODE_SINGLE_ORIGIN_DEV", "");
  vi.stubEnv("VITE_HTTP_URL", "");
  vi.stubEnv("VITE_WS_URL", "");
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const { default: config } = await import("../vite.config");
  return config({ command, mode: "production" });
}

it("refuses to build a web app whose own server is another machine", async () => {
  for (const env of [
    { VITE_HTTP_URL: "https://other-machine.example" },
    { VITE_WS_URL: "wss://other-machine.example" },
    { VITE_HTTP_URL: "//other-machine.example" },
    { VITE_HTTP_URL: "https://other-machine.example", VITE_HOSTED_APP_CHANNEL: "latest" },
  ]) {
    await expect(configure("build", env)).rejects.toThrow("names another machine");
    vi.resetModules();
  }
  await configure("build", {
    VITE_HTTP_URL: "http://127.0.0.1:3773",
    VITE_WS_URL: "ws://[::1]:3773",
  });
  vi.resetModules();
  await configure("serve", { VITE_HTTP_URL: "https://other-machine.example" });
});
