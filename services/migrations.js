// services/migrations.js
// Migrations de données lancées au démarrage du serveur. Elles doivent être idempotentes.
import Company from "../models/company.model.js";
import User from "../models/user.model.js";

/**
 * Chaque entreprise doit avoir un patron (role "owner").
 * Pour les entreprises créées avant l'arrivée de ce rôle : le créateur s'il est
 * encore membre et manager, sinon le plus ancien manager, sinon le plus ancien membre actif.
 */
export async function ensureCompanyOwners() {
  const companies = await Company.find().select("_id createdBy").lean();
  let promoted = 0;

  for (const company of companies) {
    const hasOwner = await User.exists({ companyId: company._id, role: "owner" });
    if (hasOwner) continue;

    const members = await User.find({ companyId: company._id, role: { $ne: "admin" } })
      .select("_id role isActive createdAt")
      .sort({ createdAt: 1 })
      .lean();
    if (!members.length) continue;

    const managers = members.filter((m) => m.role === "manager");
    const creator = managers.find((m) => String(m._id) === String(company.createdBy));
    const next =
      creator ||
      managers.find((m) => m.isActive !== false) ||
      managers[0] ||
      members.find((m) => m.isActive !== false) ||
      members[0];

    await User.updateOne({ _id: next._id }, { $set: { role: "owner", isActive: true } });
    promoted++;
  }

  if (promoted) console.log(`Migration : ${promoted} patron(s) désigné(s) pour les entreprises existantes.`);
  return promoted;
}
