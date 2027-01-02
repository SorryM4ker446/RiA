import { gatewayDraft } from "../../electron/model-providers.ts";
import { realProvider } from "./real-provider.ts";
import { meteredFetch } from "./real-transport.ts";

const { LOCAL_DATABASE_FILE, RIA_REQUEST_LOG, RIA_REQUEST_LIMIT_USD, APP_RUNTIME, RIA_MODEL_GATEWAYS } = process.env;
if (APP_RUNTIME !== "test" || !LOCAL_DATABASE_FILE || !RIA_REQUEST_LOG || !RIA_REQUEST_LIMIT_USD) {
  throw new Error("Request accounting requires an isolated real-model test service");
}
const { provider, modelId, imageModelId, gateway } = realProvider();
let gateways: unknown;
try { gateways = JSON.parse(RIA_MODEL_GATEWAYS ?? "[]"); }
catch { throw new Error("Invalid model connection for request accounting"); }
const registered = Array.isArray(gateways) && gateways.length === 1 ? gatewayDraft(gateways[0]) : null;
if (gateway ? registered?.id !== provider || registered.baseURL !== gateway.baseURL || registered.protocol !== gateway.protocol
  : !Array.isArray(gateways) || gateways.length !== 0) {
  throw new Error("Request accounting requires exactly the selected model connection");
}
globalThis.fetch = meteredFetch(globalThis.fetch, LOCAL_DATABASE_FILE, RIA_REQUEST_LOG, Number(RIA_REQUEST_LIMIT_USD), {
  provider, model: modelId, imageModel: imageModelId ?? "", gateway,
});
