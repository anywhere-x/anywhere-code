import { Router } from "express";
import { sendEngineError } from "../services/engine-errors";
import { getAgentDeviceEnvironments, replaceAgentDeviceEnvironment } from "../services/agent-device-env";
import { enginePrincipalForRequest } from "./engine-connections";

const router = Router();
router.get("/", (req, res) => {
  try {
    const { owner_user_id: owner } = enginePrincipalForRequest(req);
    res.set("Cache-Control", "no-store").json(getAgentDeviceEnvironments(owner));
  } catch (error) { sendEngineError(res, error); }
});
router.put("/", (req, res) => {
  try {
    const { owner_user_id: owner } = enginePrincipalForRequest(req);
    replaceAgentDeviceEnvironment(owner, req.body);
    res.set("Cache-Control", "no-store").json(getAgentDeviceEnvironments(owner));
  } catch (error) { sendEngineError(res, error); }
});
export default router;
