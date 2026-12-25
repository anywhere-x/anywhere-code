import { Router } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createProductToolsServer, verifyProductToolsPrincipal, type ProductToolsPrincipal } from "../services/product-tools";

const router = Router();
router.all("/", async (req, res) => {
  let principal: ProductToolsPrincipal;
  try { principal = verifyProductToolsPrincipal(req.headers.authorization); }
  catch { res.status(401).json({ error: "Product tools authorization failed" }); return; }
  const server = createProductToolsServer(principal.owner, principal.scope);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { void transport.close(); void server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch {
    if (!res.headersSent) res.status(400).json({ error: "Invalid product tools request" });
    else res.end();
  }
});
export default router;
