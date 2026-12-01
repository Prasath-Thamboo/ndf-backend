// middlewares/requireManager.js
// Accès à l'espace manager : manager, patron (owner) ou admin
import { isLead } from "../utils/roles.js";

export function requireManager(req, res, next) {
  if (isLead(req.user?.role)) return next();
  return res.status(403).json({ message: "Accès refusé (manager requis)" });
}
