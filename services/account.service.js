// services/account.service.js
// Suppression complète d'un compte : notes, justificatifs, entreprise orpheline.
// Utilisé par l'administration et par la suppression de son propre compte (RGPD).
import User from "../models/user.model.js";
import Company from "../models/company.model.js";
import Expense from "../models/expense.model.js";
import { deleteReceipt } from "./storage.service.js";

/**
 * Raison empêchant la suppression, ou null si elle est possible.
 * Une entreprise qui a encore des membres doit garder un patron.
 */
export async function accountDeletionBlocker(target) {
  if (target.companyId && target.role === "owner") {
    const otherMembers = await User.countDocuments({
      companyId: target.companyId,
      _id: { $ne: target._id },
    });
    if (otherMembers > 0) return "OWNER_TRANSFER_REQUIRED";
  }
  return null;
}

/** Supprime le compte, ses notes et leurs justificatifs. */
export async function deleteAccount(target) {
  const expenses = await Expense.find({ user: target._id }).select("receipt");
  await Expense.deleteMany({ user: target._id });
  await Promise.all(expenses.map((e) => deleteReceipt(e.receipt)));

  // dernier membre d'une entreprise → l'entreprise disparaît avec lui
  let companyDeleted = false;
  if (target.companyId) {
    const remaining = await User.countDocuments({ companyId: target.companyId, _id: { $ne: target._id } });
    if (remaining === 0) {
      await Company.deleteOne({ _id: target.companyId });
      companyDeleted = true;
    }
  }

  await target.deleteOne();

  return { expensesDeleted: expenses.length, companyDeleted };
}
