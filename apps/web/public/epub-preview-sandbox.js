// Mobile serves the EPUB reader on RTC routes in a sandbox with an opaque origin, where Web
// Storage and cookies throw and workers only start from data: URLs. A classic script, so it runs
// before any module. Classic workers would see a data: self.location; the build emits only ES ones.
if (self.origin === "null") {
  for (const name of ["localStorage", "sessionStorage"]) {
    const values = new Map();
    const storage = {
      get length() {
        return values.size;
      },
      clear: () => values.clear(),
      getItem: (key) => values.get(key) ?? null,
      key: (index) => [...values.keys()][index] ?? null,
      removeItem: (key) => void values.delete(key),
      setItem: (key, value) => void values.set(key, String(value)),
    };
    Object.defineProperty(window, name, { value: storage, configurable: true });
  }
  Object.defineProperty(document, "cookie", { get: () => "", set: () => {}, configurable: true });
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(url, options) {
      const script = JSON.stringify(new URL(url, location.href).href);
      const module = options?.type === "module";
      const source = module ? `import ${script};` : `importScripts(${script});`;
      super(`data:text/javascript,${encodeURIComponent(source)}`, options);
    }
  };
}
