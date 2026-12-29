import { DEFAULT_PORT, PROVIDER_ID, resolveMagpieConfigDir } from "./lib/config.mjs";
import { createBridgeRuntime } from "./lib/provider.mjs";
import { startSettingsServer } from "./lib/server.mjs";

let runtime = null;
let serverPromise = null;

function getRuntime() {
  if (!runtime) {
    runtime = createBridgeRuntime({
      configDir: resolveMagpieConfigDir(),
    });
  }
  return runtime;
}

function ensureServer(options) {
  if (!serverPromise) {
    const rawPort = Number(options?.port);
    const port = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : DEFAULT_PORT;
    serverPromise = startSettingsServer({
      port,
      runtime: getRuntime(),
    }).catch((err) => {
      console.error("[translate-bridge] settings server failed:", err?.message || err);
      serverPromise = null;
      return null;
    });
  }
  return serverPromise;
}

export async function TranslateBridgePlugin(_input, options) {
  void ensureServer(options);
  return getRuntime().buildPluginHooks();
}

export default {
  id: PROVIDER_ID,
  server: TranslateBridgePlugin,
};
