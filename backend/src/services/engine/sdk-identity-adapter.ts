import { fetchTransportKey, createProductIdentityProbe, fetchProductIdentity, signProductJwt } from "@anywhere-x/engine-sdk";
import fs from "node:fs";
import path from "node:path";
import type { EngineIdentitySDK } from "./identity";
/** Production adapter consumes only the SDK's published product identity contract. */
export function installedEngineIdentitySDK(): EngineIdentitySDK {
  const metadata = JSON.parse(fs.readFileSync(path.join(path.dirname(require.resolve("@anywhere-x/engine-sdk")), "..", "package.json"), "utf8")) as { version: string };
  return Object.freeze({
    version: metadata.version,
    discover: (input: Parameters<EngineIdentitySDK["discover"]>[0]) => fetchTransportKey(input),
    createIdentityProbe: (input: Parameters<EngineIdentitySDK["createIdentityProbe"]>[0]) => createProductIdentityProbe(input),
    async identity(input: Parameters<EngineIdentitySDK["identity"]>[0]) {
      const result = await fetchProductIdentity({ purpose: "probe", baseUrl: input.baseUrl, authorization: input.authorization, expectedProductId: input.product_id, expectedProbeNonce: input.nonce, fetch: input.fetch });
      const { probe_nonce, ...identity } = result;
      return { ...identity, nonce: probe_nonce };
    },
    signProductJwt,
  });
}
