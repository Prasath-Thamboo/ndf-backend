import express from "express";
import mongoose from "mongoose";
import Company from "../models/company.model.js";
import User from "../models/user.model.js";
import { authenticate } from "../middlewares/auth.js";
import { requireManager } from "../middlewares/requireManager.js";
import { logAudit } from "../services/audit.service.js";
import { isLead } from "../utils/roles.js";

const router = express.Router();

/**
 * GET /api/company/me
 * Renvoie la company du user (manager/employee) + inviteCode si manager
 */
router.get("/me", authenticate, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("companyId role accountType");
    if (!user) return res.status(401).json({ message: "Utilisateur introuvable" });

    if (user.accountType !== "company" || !user.companyId) {
      return res.status(400).json({ message: "Compte non rattaché à une entreprise" });
    }

    const company = await Company.findById(user.companyId).select("name inviteCode createdBy");
    if (!company) return res.status(404).json({ message: "Entreprise introuvable" });

    const canSeeInvite = isLead(user.role);

    return res.json({
      id: company._id,
      name: company.name,
      inviteCode: canSeeInvite ? company.inviteCode : null,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ message: "Erreur chargement entreprise" });
  }
});

/**
 * GET /api/company/employees
 * Liste des employés (et manager) de la company — manager only
 */
router.get("/employees", authenticate, requireManager, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("companyId accountType role");
    if (!user) return res.status(401).json({ message: "Utilisateur introuvable" });

    if (user.accountType !== "company" || !user.companyId) {
      return res.status(400).json({ message: "Action réservée au mode entreprise" });
    }

    const employees = await User.find({ companyId: user.companyId })
      .select("name email role isActive createdAt")
      .sort({ createdAt: -1 });

    // patron, puis managers, puis employés
    const rank = { owner: 0, admin: 0, manager: 1, employee: 2 };
    employees.sort((a, b) => (rank[a.role] ?? 3) - (rank[b.role] ?? 3));

    return res.json(employees);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ message: "Erreur chargement employés" });
  }
});

/**
 * PATCH /api/company/employees/:id — manager ou patron
 * body: { isActive: boolean } ou { role: "employee" | "manager" | "owner" }
 * - isActive : un manager active/désactive les employés ; le patron aussi les managers
 * - role "manager" : le patron nomme un employé actif manager
 * - role "employee" : le patron retire un manager ; un manager peut se retirer lui-même
 * - role "owner" : le patron transmet son rôle (il devient manager)
 */
router.patch("/employees/:id", authenticate, requireManager, async (req, res) => {
  try {
    const actor = await User.findById(req.user.id).select("companyId accountType role");
    if (!actor) return res.status(401).json({ message: "Utilisateur introuvable" });

    if (actor.accountType !== "company" || !actor.companyId) {
      return res.status(400).json({ message: "Action réservée au mode entreprise" });
    }

    const { isActive, role } = req.body || {};
    if (isActive !== undefined && typeof isActive !== "boolean") {
      return res.status(400).json({ message: "isActive doit être un boolean" });
    }
    if (role !== undefined && !["employee", "manager", "owner"].includes(role)) {
      return res.status(400).json({ message: "Rôle invalide" });
    }
    if (isActive === undefined && role === undefined) {
      return res.status(400).json({ message: "Aucune donnée à mettre à jour" });
    }
    if (isActive !== undefined && role !== undefined) {
      return res.status(400).json({ message: "Modifiez le statut et le rôle séparément" });
    }

    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Identifiant invalide" });
    }
    const target = await User.findById(req.params.id).select("companyId role isActive");
    if (!target) return res.status(404).json({ message: "Employé introuvable" });

    if (String(target.companyId || "") !== String(actor.companyId || "")) {
      return res.status(403).json({ message: "Accès refusé" });
    }

    const isOwner = actor.role === "owner";
    const isSelf = String(target._id) === String(req.user.id);
    const before = { isActive: target.isActive, role: target.role };
    let action = "company.member.role_changed";

    if (isActive !== undefined) {
      action = "company.member.status_changed";
      const allowed = isOwner ? ["employee", "manager"] : ["employee"];
      if (isSelf || !allowed.includes(target.role)) {
        return res.status(400).json({
          message: isOwner
            ? "Action impossible sur ce compte"
            : "Action autorisée uniquement sur un employé",
        });
      }
      target.isActive = isActive;
    } else if (role === "manager") {
      if (!isOwner) {
        return res.status(403).json({ message: "Seul le patron peut nommer un manager" });
      }
      if (target.role !== "employee") {
        return res.status(400).json({ message: "Ce membre n'est pas employé" });
      }
      if (target.isActive === false) {
        return res.status(400).json({ message: "Réactivez d'abord cet employé" });
      }
      target.role = "manager";
    } else if (role === "employee") {
      if (target.role !== "manager") {
        return res.status(400).json({ message: "Ce membre n'est pas manager" });
      }
      if (!isOwner && !isSelf) {
        return res
          .status(403)
          .json({ message: "Seul le patron peut retirer le rôle d'un autre manager" });
      }
      target.role = "employee";
    } else {
      // role === "owner" : transmission du rôle de patron
      if (!isOwner) {
        return res.status(403).json({ message: "Seul le patron peut transmettre son rôle" });
      }
      if (isSelf) {
        return res.status(400).json({ message: "Vous êtes déjà le patron" });
      }
      if (target.isActive === false) {
        return res.status(400).json({ message: "Réactivez d'abord ce membre" });
      }
      action = "company.owner.transferred";
      target.role = "owner";
    }

    await target.save();
    if (action === "company.owner.transferred") {
      await User.updateOne({ _id: actor._id }, { $set: { role: "manager" } });
    }

    await logAudit({
      req,
      actorId: req.user.id,
      companyId: actor.companyId,
      action,
      targetType: "user",
      targetId: target._id,
      metadata: { before, after: { isActive: target.isActive, role: target.role } },
    });

    return res.json({
      ok: true,
      userId: target._id,
      isActive: target.isActive,
      role: target.role,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ message: "Erreur mise à jour employé" });
  }
});

/**
 * POST /api/company/invite/regenerate
 * Régénère un nouveau code (manager only)
 */
router.post("/invite/regenerate", authenticate, requireManager, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("companyId accountType");
    if (!user) return res.status(401).json({ message: "Utilisateur introuvable" });

    if (user.accountType !== "company" || !user.companyId) {
      return res.status(400).json({ message: "Action réservée au mode entreprise" });
    }

    const company = await Company.findById(user.companyId);
    if (!company) return res.status(404).json({ message: "Entreprise introuvable" });

    company.inviteCode = await createUniqueInviteCode();
    await company.save();

    return res.json({ inviteCode: company.inviteCode });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ message: "Erreur regeneration code" });
  }
});

export default router;

// ----- helpers -----
function generateInviteCode(length = 6) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < length; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

async function createUniqueInviteCode() {
  for (let i = 0; i < 10; i++) {
    const code = generateInviteCode(6);
    const exists = await Company.findOne({ inviteCode: code });
    if (!exists) return code;
  }
  throw new Error("Impossible de générer un code unique");
}
