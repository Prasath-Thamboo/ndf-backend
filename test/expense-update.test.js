// Modification d'une note de frais (PATCH /api/expenses/:id).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import AuditLog from "../models/auditLog.model.js";
import {
  setupTestApp,
  ctx,
  auth,
  createSolo,
  createCompany,
  createExpense,
  receiptFile,
} from "./helpers.js";

setupTestApp();

const update = (token, id, body) =>
  ctx.api.patch(`/api/expenses/${id}`).set(auth(token)).send(body);

describe("Modification d'une note", () => {
  it("l'employé corrige sa note en attente", async () => {
    const { employees } = await createCompany(1);
    const note = await createExpense(employees[0].token, { amount: 12.5 });

    const res = await update(employees[0].token, note._id, {
      title: "  Taxi aéroport ",
      amount: "42,30",
      category: "repas",
      date: "2026-11-21",
      description: "Retour client",
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.title, "Taxi aéroport");
    assert.equal(res.body.amount, 42.3);
    assert.equal(res.body.category, "repas");
    assert.equal(res.body.status, "pending");
    assert.equal(new Date(res.body.date).toISOString().slice(0, 10), "2026-11-21");

    const log = await AuditLog.findOne({ action: "expense.updated", targetId: note._id });
    assert.ok(log);
    assert.deepEqual(log.metadata.fields.sort(), ["amount", "category", "date", "description", "title"]);
  });

  it("une note refusée corrigée repart en validation", async () => {
    const { manager, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);
    const rej = await ctx.api
      .patch(`/api/expenses/${note._id}/reject`)
      .set(auth(manager.token))
      .send({ reason: "Montant illisible" });
    assert.equal(rej.status, 200);

    const res = await update(employees[0].token, note._id, { amount: 15 });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "pending");
    assert.equal(res.body.rejectionReason, "");
    assert.equal(res.body.validatedBy, null);
  });

  it("une note validée en entreprise ne peut plus être modifiée", async () => {
    const { manager, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);
    await ctx.api.patch(`/api/expenses/${note._id}/approve`).set(auth(manager.token));

    const res = await update(employees[0].token, note._id, { amount: 99 });
    assert.equal(res.status, 400);
  });

  it("un compte solo peut toujours modifier sa note", async () => {
    const user = await createSolo();
    const note = await createExpense(user.token); // validée d'office
    const res = await update(user.token, note._id, { title: "Hôtel" });
    assert.equal(res.status, 200);
    assert.equal(res.body.title, "Hôtel");
    assert.equal(res.body.status, "approved");
  });

  it("ni le manager ni un collègue ne peuvent modifier la note d'un employé", async () => {
    const { manager, employees } = await createCompany(2);
    const note = await createExpense(employees[0].token);

    assert.equal((await update(manager.token, note._id, { amount: 1 })).status, 403);
    assert.equal((await update(employees[1].token, note._id, { amount: 1 })).status, 403);
  });

  it("un autre compte solo ne peut pas modifier la note", async () => {
    const owner = await createSolo();
    const other = await createSolo();
    const note = await createExpense(owner.token);
    assert.equal((await update(other.token, note._id, { amount: 1 })).status, 403);
  });

  it("refuse les valeurs invalides", async () => {
    const user = await createSolo();
    const note = await createExpense(user.token);
    for (const body of [
      { title: "   " },
      { amount: "abc" },
      { amount: -5 },
      { amount: 0 },
      { date: "pas-une-date" },
      { category: "voyage" },
      {},
    ]) {
      const res = await update(user.token, note._id, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  it("refuse une modification sans changement", async () => {
    const user = await createSolo();
    const note = await createExpense(user.token, { title: "Taxi" });
    assert.equal((await update(user.token, note._id, { title: "Taxi" })).status, 400);
  });

  it("remplace le justificatif et supprime l'ancien fichier", async () => {
    const user = await createSolo();
    const note = await createExpense(user.token, { receipt: true });
    const oldFile = receiptFile(note);
    assert.ok(fs.existsSync(oldFile));

    const res = await ctx.api
      .patch(`/api/expenses/${note._id}`)
      .set(auth(user.token))
      .attach("receipt", Buffer.from("%PDF-1.4\n%nouveau\n"), {
        filename: "nouveau.pdf",
        contentType: "application/pdf",
      });

    assert.equal(res.status, 200);
    assert.equal(res.body.receipt.originalName, "nouveau.pdf");
    assert.ok(!fs.existsSync(oldFile));
    assert.ok(fs.existsSync(receiptFile(res.body)));
  });

  it("n'enregistre pas le nouveau justificatif si la modification est refusée", async () => {
    const { manager, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);
    const before = fs.readdirSync(`${ctx.tmpDir}/uploads`).length;

    const res = await ctx.api
      .patch(`/api/expenses/${note._id}`)
      .set(auth(manager.token))
      .attach("receipt", Buffer.from("%PDF-1.4\n"), {
        filename: "x.pdf",
        contentType: "application/pdf",
      });

    assert.equal(res.status, 403);
    assert.equal(fs.readdirSync(`${ctx.tmpDir}/uploads`).length, before);
  });
});
