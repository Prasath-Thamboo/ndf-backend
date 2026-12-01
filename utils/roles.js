// utils/roles.js
// Rôles dans une entreprise :
// - employee : saisit ses notes, validées par un manager ou le patron
// - manager  : valide les notes des employés ; ses propres notes sont validées par le patron
// - owner    : le patron (un seul par entreprise) : valide toutes les notes,
//              les siennes sont validées d'office ; seul à nommer ou retirer les managers
// - admin    : administrateur du site
// Un compte solo a le rôle "manager" mais n'a pas de circuit de validation.

export const ROLES = ["employee", "manager", "owner", "admin"];

/** Rôles qui ont accès à l'espace manager (valider, gérer l'équipe). */
export const isLead = (role) => role === "manager" || role === "owner" || role === "admin";

/** Notes validées d'office : compte solo ou patron (personne au-dessus). */
export function isSelfValidated(accountType, role, companyId) {
  return accountType === "solo" || !companyId || role === "owner";
}

/**
 * Le validateur peut-il traiter une note de cet auteur ?
 * Jamais sa propre note ; le patron (et l'admin) valide tout le monde,
 * un manager uniquement les employés.
 */
export function canValidateFor(validatorRole, authorRole) {
  if (validatorRole === "owner" || validatorRole === "admin") return true;
  if (validatorRole === "manager") return authorRole === "employee";
  return false;
}

/**
 * Peut-il marquer une note comme remboursée (ou annuler) ?
 * - sa propre note : seulement sans circuit de validation (solo, patron)
 * - la note d'un autre : mêmes règles que la validation
 */
export function canReimburse(actor, authorRole, isAuthor) {
  if (isAuthor) return isSelfValidated(actor.accountType, actor.role, actor.companyId);
  return Boolean(actor.companyId) && canValidateFor(actor.role, authorRole);
}
