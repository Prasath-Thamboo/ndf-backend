// routes/expense.routes.js
import express from "express";
import mongoose from "mongoose";
import Expense from "../models/expense.model.js";
import User from "../models/user.model.js";
import { authenticate } from "../middlewares/auth.js";
import { requireManager } from "../middlewares/requireManager.js";
import upload from "../middlewares/upload.js";
import {
  saveReceipt,
  readReceipt,
  deleteReceipt,
} from "../services/storage.service.js";
import { sendExpenseEmail, isMailConfigured } from "../services/mail.service.js";
import { logAudit } from "../services/audit.service.js";
import { isLead, isSelfValidated, canValidateFor, canReimburse } from "../utils/roles.js";
import {
  ExportError,
  parseExportFilters,
  loadExport,
  toCsv,
  toPdf,
  eur,
} from "../services/export.service.js";

const router = express.Router();

const MAX_PAGE = 200;

const isManagerRole = (u) => isLead(u.role);

/**
 * Règle d'accès commune (lecture / suppression / justificatif) :
 * - solo ou sans entreprise : uniquement ses notes
 * - entreprise : même company, et manager ou propriétaire
 */
function canAccessExpense(dbUser, expense, userId) {
  const isOwner = String(expense.user) === String(userId);
  if (dbUser.accountType === "solo" || !dbUser.companyId) return isOwner;
  if (String(expense.companyId || "") !== String(dbUser.companyId)) return false;
  return isManagerRole(dbUser) || isOwner;
}

/**
 * ===========================
 * CRÉATION MANUELLE (+ justificatif)
 * POST /api/expenses
 * ===========================
 */
router.post("/", authenticate, upload.single("receipt"), async (req, res) => {
  try {
    const { title, amount, date, category, description, userId } = req.body;

    if (!title || !amount || !date) {
      return res.status(400).json({
        message: "Titre, montant et date sont obligatoires",
      });
    }

    const dbUser = await User.findById(req.user.id).select(
      "accountType companyId role"
    );
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    const isCompany = dbUser.accountType === "company";
    const isManager = isCompany && isLead(dbUser.role);

    // =========================
    // Propriétaire et statut initial
    // - employé : pour lui-même, en attente
    // - manager / patron : pour lui-même (userId absent) ou pour un membre
    //   qu'il peut valider ; note pour un autre membre = validée d'office
    // - note personnelle : validée d'office pour le patron (et le solo),
    //   en attente du patron pour un manager
    // =========================
    let targetUserId = req.user.id;
    let autoApprove = isSelfValidated(dbUser.accountType, dbUser.role, dbUser.companyId);

    const uid = typeof userId === "string" ? userId.trim() : "";

    if (isManager && uid && uid !== String(req.user.id)) {
      const target = await User.findById(uid).select("_id role accountType companyId isActive");

      if (!target) {
        return res.status(404).json({ message: "Utilisateur cible introuvable" });
      }
      if (target.accountType !== "company" || !target.companyId) {
        return res.status(400).json({ message: "Utilisateur cible invalide" });
      }
      if (String(target.companyId) !== String(dbUser.companyId)) {
        return res.status(403).json({ message: "Utilisateur cible hors entreprise" });
      }
      if (!canValidateFor(dbUser.role, target.role)) {
        return res.status(400).json({
          message:
            dbUser.role === "manager"
              ? "Un manager ne peut créer des notes que pour des employés."
              : "Utilisateur cible invalide",
        });
      }
      if (target.isActive === false) {
        return res.status(400).json({ message: "Employé désactivé" });
      }

      targetUserId = target._id;
      autoApprove = true;
    } else if (!isManager && uid && uid !== String(req.user.id)) {
      return res
        .status(403)
        .json({ message: "Vous ne pouvez créer des notes que pour vous-même." });
    }

    const initialStatus = autoApprove ? "approved" : "pending";
    const validatedBy = autoApprove ? req.user.id : null;
    const validatedAt = autoApprove ? new Date() : null;

    // Le justificatif n'est enregistré qu'une fois toutes les vérifications passées
    const receipt = req.file ? await saveReceipt(req.file) : null;

    let expense;
    try {
      expense = await Expense.create({
        user: targetUserId,
        companyId: dbUser.companyId || null,
        title,
        amount: Number(amount),
        date: new Date(date),
        category,
        description,
        receipt,
        createdByAI: false,
        status: initialStatus,
        validatedBy,
        validatedAt,
        rejectionReason: "",
      });
    } catch (err) {
      await deleteReceipt(receipt);
      throw err;
    }

    // ✅ Audit log: création
    await logAudit({
      req,
      actorId: req.user.id,
      companyId: dbUser.companyId || null,
      action: "expense.created",
      targetType: "expense",
      targetId: expense._id,
      metadata: {
        forUserId: String(targetUserId),
        amount: Number(expense.amount),
        status: expense.status,
        createdByAI: false,
      },
    });

    return res.status(201).json(expense);
  } catch (err) {
    console.error("Erreur création note :", err);
    return res.status(500).json({
      message: "Erreur lors de la création de la note de frais",
    });
  }
});

/**
 * ===========================
 * LISTE DES NOTES
 * GET /api/expenses
 * - solo: ses notes
 * - employee: ses notes
 * - manager: notes de sa company
 * + query optionnelle: ?status=pending|approved|rejected|reimbursed
 * ===========================
 */
router.get("/", authenticate, async (req, res) => {
  try {
    const dbUser = await User.findById(req.user.id).select(
      "accountType companyId role"
    );
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    let filter = {};

    if (dbUser.accountType === "solo") {
      filter = { user: req.user.id };
    } else {
      if (!dbUser.companyId) {
        filter = { user: req.user.id };
      } else {
        if (isLead(dbUser.role)) {
          filter = { companyId: dbUser.companyId };
        } else {
          filter = { user: req.user.id, companyId: dbUser.companyId };
        }
      }
    }

    // filtre optionnel par status via query string
    const { status } = req.query;
    if (status) {
      const allowed = ["pending", "approved", "rejected", "reimbursed"];
      if (!allowed.includes(status)) {
        return res.status(400).json({ message: "Statut invalide" });
      }
      filter.status = status;
    }

    // populate
    let query = Expense.find(filter)
      .sort({ date: -1, createdAt: -1 })
      .populate("validatedBy", "name email")
      .populate("reimbursedBy", "name email");

    if (isLead(dbUser.role)) {
      query = query.populate("user", "name email role");
    }

    // Pagination optionnelle : ?limit=N[&skip=M] → { items, total, amount, hasMore }
    // (sans limit : tableau complet, comme avant)
    if (req.query.limit !== undefined) {
      const limit = Number(req.query.limit);
      const skip = Number(req.query.skip ?? 0);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
        return res.status(400).json({ message: `limit doit être entre 1 et ${MAX_PAGE}` });
      }
      if (!Number.isInteger(skip) || skip < 0) {
        return res.status(400).json({ message: "skip invalide" });
      }

      const [items, agg] = await Promise.all([
        query.skip(skip).limit(limit),
        // aggregate ne convertit pas les types comme find : ObjectId explicites
        Expense.aggregate([
          {
            $match: {
              ...filter,
              ...(filter.user && { user: new mongoose.Types.ObjectId(String(filter.user)) }),
              ...(filter.companyId && {
                companyId: new mongoose.Types.ObjectId(String(filter.companyId)),
              }),
            },
          },
          { $group: { _id: null, total: { $sum: 1 }, amount: { $sum: "$amount" } } },
        ]),
      ]);
      const total = agg[0]?.total || 0;
      return res.json({
        items,
        total,
        amount: Math.round((agg[0]?.amount || 0) * 100) / 100,
        hasMore: skip + items.length < total,
      });
    }

    const expenses = await query;
    return res.json(expenses);
  } catch (err) {
    console.error("Erreur chargement notes :", err);
    return res
      .status(500)
      .json({ message: "Erreur lors du chargement des notes de frais" });
  }
});

/**
 * ===========================
 * EXPORT (téléchargement CSV / PDF)
 * GET /api/expenses/export?format=csv|pdf&dateFrom=AAAA-MM-JJ&dateTo=AAAA-MM-JJ&status=all|pending|approved|rejected|reimbursed
 * - solo : ses notes (tous statuts par défaut)
 * - entreprise : manager / patron, notes de l'entreprise (approuvées par défaut)
 * ===========================
 */
router.get("/export", authenticate, async (req, res) => {
  try {
    const format = String(req.query.format || "csv");
    if (!["csv", "pdf"].includes(format)) {
      return res.status(400).json({ message: "Format invalide (csv ou pdf)" });
    }

    const dbUser = await User.findById(req.user.id).select(
      "accountType companyId role email name"
    );
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    const filters = parseExportFilters(req.query, dbUser);
    const data = await loadExport(dbUser, filters);

    const content = format === "csv" ? toCsv(data) : await toPdf(data);

    await logAudit({
      req,
      actorId: req.user.id,
      companyId: dbUser.companyId || null,
      action: "expenses.exported",
      targetType: "user",
      targetId: dbUser._id,
      metadata: {
        format,
        count: data.expenses.length,
        total: data.total,
        dateFrom: req.query.dateFrom || null,
        dateTo: req.query.dateTo || null,
        status: filters.status,
      },
    });

    res.type(format === "csv" ? "text/csv; charset=utf-8" : "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${data.fileBase}.${format}"`);
    res.setHeader("Cache-Control", "private, no-store");
    return res.send(content);
  } catch (err) {
    if (err instanceof ExportError) {
      return res.status(err.status).json({ message: err.message });
    }
    console.error("Erreur export notes :", err);
    return res.status(500).json({ message: "Erreur lors de l'export" });
  }
});

/**
 * ===========================
 * LIRE UNE NOTE
 * GET /api/expenses/:id
 * ===========================
 */
router.get("/:id", authenticate, async (req, res) => {
  try {
    const dbUser = await User.findById(req.user.id).select(
      "accountType companyId role"
    );
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) return res.status(404).json({ message: "Note introuvable" });

    if (!canAccessExpense(dbUser, expense, req.user.id)) {
      return res.status(403).json({ message: "Accès refusé" });
    }

    return res.json(expense);
  } catch (err) {
    console.error("Erreur lecture note :", err);
    return res
      .status(500)
      .json({ message: "Erreur lors de la lecture de la note de frais" });
  }
});

/**
 * ===========================
 * JUSTIFICATIF D'UNE NOTE
 * GET /api/expenses/:id/receipt
 * ===========================
 */
router.get("/:id/receipt", authenticate, async (req, res) => {
  try {
    const dbUser = await User.findById(req.user.id).select(
      "accountType companyId role"
    );
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    const expense = await Expense.findById(req.params.id).select(
      "user companyId receipt"
    );
    if (!expense) return res.status(404).json({ message: "Note introuvable" });

    if (!canAccessExpense(dbUser, expense, req.user.id)) {
      return res.status(403).json({ message: "Accès refusé" });
    }

    if (!expense.receipt?.path) {
      return res.status(404).json({ message: "Aucun justificatif" });
    }

    const content = await readReceipt(expense.receipt);
    if (!content) {
      return res.status(404).json({ message: "Justificatif introuvable" });
    }

    if (expense.receipt.mimeType) res.type(expense.receipt.mimeType);
    res.setHeader("Cache-Control", "private, no-store");
    return res.send(content);
  } catch (err) {
    console.error("Erreur lecture justificatif :", err);
    return res
      .status(500)
      .json({ message: "Erreur lors de la lecture du justificatif" });
  }
});

/**
 * ===========================
 * SUPPRESSION (entreprise : si pending ; solo : toujours)
 * DELETE /api/expenses/:id
 * ===========================
 */
router.delete("/:id", authenticate, async (req, res) => {
  try {
    const dbUser = await User.findById(req.user.id).select(
      "accountType companyId role"
    );
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) return res.status(404).json({ message: "Note introuvable" });

    // droits (manager/admin de la company ou propriétaire)
    if (!canAccessExpense(dbUser, expense, req.user.id)) {
      return res.status(403).json({ message: "Accès refusé" });
    }

    const isAuthor = String(expense.user) === String(req.user.id);

    // un manager ne supprime que les notes qu'il pourrait valider
    if (!isAuthor) {
      const author = await User.findById(expense.user).select("role");
      if (!canValidateFor(dbUser.role, author?.role)) {
        return res.status(403).json({ message: "Accès refusé" });
      }
    }

    // entreprise : seules les notes en attente se suppriment ;
    // solo et patron (pour ses propres notes) : pas de circuit de validation
    const status = expense.status ?? "pending";
    const selfManaged =
      !expense.companyId ||
      (isAuthor && isSelfValidated(dbUser.accountType, dbUser.role, expense.companyId));
    if (!selfManaged && status !== "pending") {
      return res
        .status(400)
        .json({ message: "Suppression impossible : la note a déjà été traitée" });
    }

    await expense.deleteOne();
    await deleteReceipt(expense.receipt);

    // ✅ Audit log: suppression
    const metadata = {
      amount: Number(expense.amount) || 0,
      statusBefore: status,
    };
    if (dbUser.companyId && isManagerRole(dbUser)) {
      metadata.deletedByRole = dbUser.role;
    }

    await logAudit({
      req,
      actorId: req.user.id,
      companyId: dbUser.companyId || null,
      action: "expense.deleted",
      targetType: "expense",
      targetId: expense._id,
      metadata,
    });

    return res.json({ message: "Note supprimée" });
  } catch (err) {
    console.error("Erreur suppression note :", err);
    return res
      .status(500)
      .json({ message: "Erreur lors de la suppression de la note de frais" });
  }
});

/**
 * ===========================
 * MODIFICATION (propriétaire)
 * PATCH /api/expenses/:id   (JSON ou multipart avec "receipt")
 * - solo et patron : toujours modifiable (pas de circuit de validation)
 * - entreprise : uniquement en attente ou refusée ; une note refusée
 *   modifiée repart en attente de validation
 * ===========================
 */
const CATEGORIES = Expense.schema.path("category").enumValues;
const EDITABLE_FIELDS = ["title", "amount", "date", "category", "description"];

router.patch("/:id", authenticate, upload.single("receipt"), async (req, res) => {
  let newReceipt = null;
  try {
    const dbUser = await User.findById(req.user.id).select("accountType companyId role");
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) return res.status(404).json({ message: "Note introuvable" });

    if (!canAccessExpense(dbUser, expense, req.user.id)) {
      return res.status(403).json({ message: "Accès refusé" });
    }
    if (String(expense.user) !== String(req.user.id)) {
      return res
        .status(403)
        .json({ message: "Seul l'auteur de la note peut la modifier" });
    }

    const statusBefore = expense.status ?? "pending";
    const isSolo = isSelfValidated(dbUser.accountType, dbUser.role, expense.companyId);
    if (!isSolo && (statusBefore === "approved" || statusBefore === "reimbursed")) {
      return res.status(400).json({
        message:
          statusBefore === "reimbursed"
            ? "Une note remboursée ne peut plus être modifiée"
            : "Une note validée ne peut plus être modifiée",
      });
    }

    // ---- validation des champs envoyés ----
    const body = req.body || {};
    const updates = {};

    if (body.title !== undefined) {
      const title = String(body.title).trim();
      if (!title) return res.status(400).json({ message: "Le titre est obligatoire" });
      updates.title = title;
    }
    if (body.amount !== undefined) {
      const amount = Number(String(body.amount).replace(",", "."));
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ message: "Montant invalide" });
      }
      updates.amount = Math.round(amount * 100) / 100;
    }
    if (body.date !== undefined) {
      const date = new Date(body.date);
      if (Number.isNaN(date.getTime())) {
        return res.status(400).json({ message: "Date invalide" });
      }
      updates.date = date;
    }
    if (body.category !== undefined) {
      if (!CATEGORIES.includes(body.category)) {
        return res.status(400).json({ message: "Catégorie invalide" });
      }
      updates.category = body.category;
    }
    if (body.description !== undefined) {
      updates.description = String(body.description).trim();
    }

    // seuls les champs réellement modifiés comptent
    const changed = EDITABLE_FIELDS.filter((k) => {
      if (!(k in updates)) return false;
      const before = expense[k];
      const after = updates[k];
      if (after instanceof Date) return !before || before.getTime() !== after.getTime();
      return (before ?? "") !== after;
    });

    if (!changed.length && !req.file) {
      return res.status(400).json({ message: "Aucune modification" });
    }

    // Le justificatif n'est enregistré qu'une fois toutes les vérifications passées
    if (req.file) newReceipt = await saveReceipt(req.file);
    // copie simple : expense.receipt est un objet imbriqué qui suivrait la nouvelle valeur
    const oldReceipt =
      req.file && expense.receipt?.path ? { ...expense.toObject().receipt } : null;

    for (const k of changed) expense[k] = updates[k];
    if (newReceipt) expense.receipt = newReceipt;

    // une note refusée corrigée repart en validation
    if (!isSolo && statusBefore === "rejected") {
      expense.status = "pending";
      expense.validatedBy = null;
      expense.validatedAt = null;
      expense.rejectionReason = "";
    }

    await expense.save();
    newReceipt = null; // désormais rattaché à la note
    if (oldReceipt?.path) await deleteReceipt(oldReceipt);

    const metadata = { fields: changed, receiptReplaced: Boolean(req.file) };
    if (changed.includes("amount")) metadata.amount = expense.amount;
    if (expense.status !== statusBefore) {
      metadata.statusBefore = statusBefore;
      metadata.statusAfter = expense.status;
    }

    await logAudit({
      req,
      actorId: req.user.id,
      companyId: dbUser.companyId || null,
      action: "expense.updated",
      targetType: "expense",
      targetId: expense._id,
      metadata,
    });

    return res.json(expense);
  } catch (err) {
    if (newReceipt) await deleteReceipt(newReceipt);
    console.error("Erreur modification note :", err);
    return res
      .status(500)
      .json({ message: "Erreur lors de la modification de la note de frais" });
  }
});

/**
 * ===========================
 * VALIDATION (manager : notes d'employés ; patron : toutes)
 * PATCH /api/expenses/:id/approve
 * ===========================
 */
router.patch("/:id/approve", authenticate, requireManager, async (req, res) => {
  try {
    const dbUser = await User.findById(req.user.id).select(
      "accountType companyId role"
    );
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    if (dbUser.accountType !== "company" || !dbUser.companyId) {
      return res
        .status(400)
        .json({ message: "Action réservée au mode entreprise" });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) return res.status(404).json({ message: "Note introuvable" });

    if (!expense.companyId) {
      return res.status(400).json({ message: "Note hors entreprise" });
    }

    if (String(expense.companyId) !== String(dbUser.companyId)) {
      return res.status(403).json({ message: "Accès refusé" });
    }

    if (String(expense.user) === String(req.user.id)) {
      return res
        .status(403)
        .json({ message: "Impossible de valider sa propre note" });
    }

    const author = await User.findById(expense.user).select("role");
    if (!canValidateFor(dbUser.role, author?.role)) {
      return res
        .status(403)
        .json({ message: "Seul le patron peut valider la note d'un manager" });
    }

    if ((expense.status ?? "pending") !== "pending") {
      return res.status(400).json({ message: "Note déjà traitée" });
    }

    expense.status = "approved";
    expense.validatedBy = req.user.id;
    expense.validatedAt = new Date();
    expense.rejectionReason = "";
    await expense.save();

    // ✅ Audit log: approve
    await logAudit({
      req,
      actorId: req.user.id,
      companyId: dbUser.companyId || null,
      action: "expense.approved",
      targetType: "expense",
      targetId: expense._id,
      metadata: {
        statusBefore: "pending",
        statusAfter: "approved",
      },
    });

    return res.json(expense);
  } catch (err) {
    console.error("Erreur validation note :", err);
    return res.status(500).json({ message: "Erreur lors de la validation" });
  }
});

/**
 * ===========================
 * REFUS (manager : notes d'employés ; patron : toutes)
 * PATCH /api/expenses/:id/reject
 * ===========================
 */
router.patch("/:id/reject", authenticate, requireManager, async (req, res) => {
  try {
    const dbUser = await User.findById(req.user.id).select(
      "accountType companyId role"
    );
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    if (dbUser.accountType !== "company" || !dbUser.companyId) {
      return res
        .status(400)
        .json({ message: "Action réservée au mode entreprise" });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) return res.status(404).json({ message: "Note introuvable" });

    if (!expense.companyId) {
      return res.status(400).json({ message: "Note hors entreprise" });
    }

    if (String(expense.companyId) !== String(dbUser.companyId)) {
      return res.status(403).json({ message: "Accès refusé" });
    }

    if (String(expense.user) === String(req.user.id)) {
      return res
        .status(403)
        .json({ message: "Impossible de refuser sa propre note" });
    }

    const author = await User.findById(expense.user).select("role");
    if (!canValidateFor(dbUser.role, author?.role)) {
      return res
        .status(403)
        .json({ message: "Seul le patron peut refuser la note d'un manager" });
    }

    if ((expense.status ?? "pending") !== "pending") {
      return res.status(400).json({ message: "Note déjà traitée" });
    }

    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim() : "";

    expense.status = "rejected";
    expense.validatedBy = req.user.id;
    expense.validatedAt = new Date();
    expense.rejectionReason = reason;
    await expense.save();

    // ✅ Audit log: reject
    await logAudit({
      req,
      actorId: req.user.id,
      companyId: dbUser.companyId || null,
      action: "expense.rejected",
      targetType: "expense",
      targetId: expense._id,
      metadata: {
        statusBefore: "pending",
        statusAfter: "rejected",
        reason: expense.rejectionReason || "",
      },
    });

    return res.json(expense);
  } catch (err) {
    console.error("Erreur refus note :", err);
    return res.status(500).json({ message: "Erreur lors du refus" });
  }
});

/**
 * ===========================
 * REMBOURSEMENT
 * Qui : celui qui peut valider la note ; pour sa propre note, solo et patron.
 * - reimbursed true  : approuvée → remboursée
 * - reimbursed false : remboursée → approuvée (annulation d'une erreur)
 * ===========================
 */

/** Règles communes : renvoie { status, message } si refusé, null sinon. */
function reimbursementError(dbUser, expense, authorRole, reimbursed, userId) {
  if (!canAccessExpense(dbUser, expense, userId)) {
    return { status: 403, message: "Accès refusé" };
  }
  const isAuthor = String(expense.user) === String(userId);
  if (!canReimburse(dbUser, isAuthor ? dbUser.role : authorRole, isAuthor)) {
    return {
      status: 403,
      message: isAuthor
        ? "Le remboursement de vos notes est indiqué par le patron"
        : "Vous ne pouvez pas indiquer le remboursement de cette note",
    };
  }
  const statusBefore = expense.status ?? "pending";
  if (reimbursed && statusBefore !== "approved") {
    return {
      status: 400,
      message:
        statusBefore === "reimbursed"
          ? "Note déjà remboursée"
          : "Seule une note approuvée peut être remboursée",
    };
  }
  if (!reimbursed && statusBefore !== "reimbursed") {
    return { status: 400, message: "La note n'est pas remboursée" };
  }
  return null;
}

async function applyReimbursement(req, dbUser, expense, reimbursed) {
  const statusBefore = expense.status ?? "pending";
  expense.status = reimbursed ? "reimbursed" : "approved";
  expense.reimbursedBy = reimbursed ? req.user.id : null;
  expense.reimbursedAt = reimbursed ? new Date() : null;
  await expense.save();

  await logAudit({
    req,
    actorId: req.user.id,
    companyId: dbUser.companyId || null,
    action: reimbursed ? "expense.reimbursed" : "expense.reimbursement_cancelled",
    targetType: "expense",
    targetId: expense._id,
    metadata: {
      statusBefore,
      statusAfter: expense.status,
      amount: Number(expense.amount) || 0,
    },
  });
}

const REIMBURSE_POPULATE = [
  { path: "validatedBy", select: "name email" },
  { path: "reimbursedBy", select: "name email" },
];

/**
 * PATCH /api/expenses/:id/reimburse   { reimbursed?: boolean (défaut true) }
 */
router.patch("/:id/reimburse", authenticate, async (req, res) => {
  try {
    const dbUser = await User.findById(req.user.id).select("accountType companyId role");
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) return res.status(404).json({ message: "Note introuvable" });

    const reimbursed = req.body?.reimbursed !== false;
    const author = await User.findById(expense.user).select("role");
    const error = reimbursementError(dbUser, expense, author?.role, reimbursed, req.user.id);
    if (error) return res.status(error.status).json({ message: error.message });

    await applyReimbursement(req, dbUser, expense, reimbursed);
    await expense.populate(REIMBURSE_POPULATE);
    return res.json(expense);
  } catch (err) {
    console.error("Erreur remboursement note :", err);
    return res.status(500).json({ message: "Erreur lors de la mise à jour du remboursement" });
  }
});

/**
 * Remboursement groupé
 * POST /api/expenses/reimburse   { ids: string[] }
 * Marque remboursées les notes autorisées ; les autres sont ignorées et listées.
 */
const MAX_BULK = 500;

router.post("/reimburse", authenticate, async (req, res) => {
  try {
    const dbUser = await User.findById(req.user.id).select("accountType companyId role");
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }

    const raw = req.body?.ids;
    if (!Array.isArray(raw) || !raw.length) {
      return res.status(400).json({ message: "Aucune note sélectionnée" });
    }
    if (raw.length > MAX_BULK) {
      return res.status(400).json({ message: `${MAX_BULK} notes maximum à la fois` });
    }
    const ids = [...new Set(raw.map(String))];
    if (!ids.every((id) => mongoose.isValidObjectId(id))) {
      return res.status(400).json({ message: "Identifiant de note invalide" });
    }

    const expenses = await Expense.find({ _id: { $in: ids } });
    const authors = await User.find({ _id: { $in: expenses.map((e) => e.user) } }).select("role");
    const roleOf = new Map(authors.map((u) => [String(u._id), u.role]));

    const updated = [];
    const skipped = [];
    const found = new Set(expenses.map((e) => String(e._id)));
    for (const id of ids) {
      if (!found.has(id)) skipped.push({ id, message: "Note introuvable" });
    }

    for (const expense of expenses) {
      const error = reimbursementError(
        dbUser,
        expense,
        roleOf.get(String(expense.user)),
        true,
        req.user.id
      );
      if (error) {
        skipped.push({ id: String(expense._id), message: error.message });
        continue;
      }
      await applyReimbursement(req, dbUser, expense, true);
      updated.push(expense);
    }

    await Expense.populate(updated, REIMBURSE_POPULATE);
    const total = Math.round(updated.reduce((s, e) => s + (Number(e.amount) || 0), 0) * 100) / 100;

    return res.json({ count: updated.length, total, expenses: updated, skipped });
  } catch (err) {
    console.error("Erreur remboursement groupé :", err);
    return res.status(500).json({ message: "Erreur lors du remboursement groupé" });
  }
});

/**
 * ===========================
 * ENVOI PAR EMAIL (BATCH)
 * POST /api/expenses/email  { to, message?, dateFrom?, dateTo?, status? }
 * Mêmes périmètre et filtres que l'export ; joint le CSV, le PDF
 * et jusqu'à 10 justificatifs.
 * ===========================
 */
router.post("/email", authenticate, async (req, res) => {
  try {
    const dbUser = await User.findById(req.user.id).select(
      "accountType companyId role email name emailVerified"
    );
    if (!dbUser) {
      return res.status(401).json({ message: "Utilisateur introuvable" });
    }
    if (dbUser.emailVerified === false) {
      return res.status(403).json({
        message: "Confirmez votre adresse email pour envoyer des emails depuis l'application.",
        code: "EMAIL_NOT_VERIFIED",
      });
    }
    // serveur sans SMTP : message clair plutôt qu'une erreur 500 après avoir généré l'export
    if (!isMailConfigured() && process.env.NODE_ENV !== "test") {
      return res.status(503).json({
        message: "L'envoi d'emails n'est pas configuré sur ce serveur. Téléchargez le CSV ou le PDF à la place.",
        code: "MAIL_NOT_CONFIGURED",
      });
    }

    const { to, message } = req.body || {};

    const toStr = typeof to === "string" ? to.trim() : "";
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(toStr)) {
      return res.status(400).json({ message: "Email destinataire invalide" });
    }

    const filters = parseExportFilters(req.body, dbUser);
    const data = await loadExport(dbUser, filters);
    const { expenses } = data;

    if (!expenses.length) {
      return res.status(400).json({ message: "Aucune note de frais sur cette sélection." });
    }

    const subject = data.isCompany
      ? `Notes de frais - ${data.ownerLabel.replace("Entreprise : ", "")}`
      : `Notes de frais - ${dbUser.name || dbUser.email || "Utilisateur"}`;

    const customMsg = typeof message === "string" ? message.trim() : "";

    const lines = [];
    lines.push("Export de notes de frais (envoyé depuis l'application)");
    lines.push(data.ownerLabel, data.periodLabel, data.statusLabel);
    if (customMsg) {
      lines.push("", "Message :", customMsg);
    }
    lines.push(
      "",
      `Nombre de notes : ${expenses.length}`,
      `Total : ${eur(data.total)}${data.breakdown ? ` (${data.breakdown})` : ""}`,
      "",
      "Le détail est joint en CSV (tableur) et en PDF."
    );

    const attachments = [
      { filename: `${data.fileBase}.csv`, content: toCsv(data), contentType: "text/csv; charset=utf-8" },
      { filename: `${data.fileBase}.pdf`, content: await toPdf(data), contentType: "application/pdf" },
    ];

    const MAX_RECEIPTS = 10;
    let receipts = 0;
    for (const e of expenses) {
      if (receipts >= MAX_RECEIPTS) break;
      if (!e.receipt?.path) continue;

      const content = await readReceipt(e.receipt);
      if (!content) continue;

      receipts++;
      attachments.push({
        filename: e.receipt.originalName || e.receipt.filename || "justificatif",
        content,
        contentType: e.receipt.mimeType,
      });
    }

    if (receipts < expenses.filter((e) => e.receipt?.path).length) {
      lines.push(`Justificatifs joints limités à ${MAX_RECEIPTS} fichiers.`);
    }

    await sendExpenseEmail({
      to: toStr,
      subject,
      text: lines.join("\n"),
      attachments,
    });

    // ✅ Audit log: email batch (log 1 event par note)
    for (const e of expenses) {
      await logAudit({
        req,
        actorId: req.user.id,
        companyId: dbUser.companyId || null,
        action: "expenses.emailed",
        targetType: "expense",
        targetId: e._id,
        metadata: {
          to: toStr,
          scope: dbUser.accountType, // solo | company
        },
      });
    }

    return res.json({
      message: "Email envoyé",
      count: expenses.length,
      attachments: receipts,
      total: data.total,
    });
  } catch (err) {
    if (err instanceof ExportError) {
      return res.status(err.status).json({ message: err.message });
    }
    console.error("Erreur envoi email (batch) :", err);
    return res
      .status(500)
      .json({ message: "Erreur lors de l'envoi de l'email" });
  }
});

export default router;
