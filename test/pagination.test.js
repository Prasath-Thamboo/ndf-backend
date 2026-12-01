// Liste paginée : GET /api/expenses?limit=&skip=
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { setupTestApp, ctx, auth, createSolo, createCompany, createExpense } from "./helpers.js";

setupTestApp();

const list = (who, q) => ctx.api.get(`/api/expenses${q}`).set(auth(who.token));

describe("Pagination de la liste", () => {
  it("sans limit : tableau complet (compatibilité)", async () => {
    const user = await createSolo();
    await createExpense(user.token);
    const res = await list(user, "");
    assert.ok(Array.isArray(res.body));
  });

  it("pages successives, total et montant globaux (solo)", async () => {
    const user = await createSolo();
    for (let i = 1; i <= 5; i++) {
      await createExpense(user.token, { amount: i, date: `2026-11-0${i}` });
    }
    const p1 = await list(user, "?limit=2");
    assert.equal(p1.status, 200);
    assert.equal(p1.body.items.length, 2);
    assert.equal(p1.body.total, 5);
    assert.equal(p1.body.amount, 15);
    assert.equal(p1.body.hasMore, true);
    assert.equal(p1.body.items[0].amount, 5, "plus récentes d'abord");

    const p3 = await list(user, "?limit=2&skip=4");
    assert.equal(p3.body.items.length, 1);
    assert.equal(p3.body.hasMore, false);
  });

  it("entreprise : filtre de statut et cloisonnement respectés", async () => {
    const acme = await createCompany(1);
    const other = await createCompany(1);
    await createExpense(acme.employees[0].token, { amount: 10 });
    await createExpense(acme.employees[0].token, { amount: 20 });
    await createExpense(other.employees[0].token, { amount: 99 });

    const res = await list(acme.owner, "?status=pending&limit=1");
    assert.equal(res.body.total, 2);
    assert.equal(res.body.amount, 30);
    assert.equal(res.body.items[0].user.name, "Employé 1", "auteur peuplé pour le manager");

    const emp = await list(acme.employees[0], "?limit=10");
    assert.equal(emp.body.total, 2);
  });

  it("refuse des paramètres invalides", async () => {
    const user = await createSolo();
    for (const q of ["?limit=0", "?limit=1000", "?limit=abc", "?limit=5&skip=-1"]) {
      assert.equal((await list(user, q)).status, 400, q);
    }
  });
});
