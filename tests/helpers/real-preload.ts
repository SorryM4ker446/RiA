import { meteredFetch } from "./real-transport.ts";

const { LOCAL_DATABASE_FILE, RIA_REQUEST_LOG, RIA_REQUEST_LIMIT_USD, APP_RUNTIME } = process.env;
if (APP_RUNTIME !== "test" || !LOCAL_DATABASE_FILE || !RIA_REQUEST_LOG || !RIA_REQUEST_LIMIT_USD) {
  throw new Error("Request accounting requires an isolated real-model test service");
}
globalThis.fetch = meteredFetch(globalThis.fetch, LOCAL_DATABASE_FILE, RIA_REQUEST_LOG, Number(RIA_REQUEST_LIMIT_USD));
