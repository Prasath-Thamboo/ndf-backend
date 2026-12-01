// Statut "remboursée" : transitions, droits, effets sur la modification et l'export.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  setupTestApp,
  ctx,
  auth,
  createSolo,
  createCompany,
  createExpense,
  promoteToManager,
} from "./helpers.js";

setupTestApp();

const reimburse = (who, note, body = {}) =>
  ctx.api.patch(`/api/expenses/${note._id}/reimburse`).set(auth(who.token)).send(body);
const approve = (who, note) =>
  ctx.api.patch(`/api/expenses/${note._id}/approve`).set(auth(who.token));

describe("Remboursement", () => {
  it("le patron rembourse une note approuvée, puis peut annuler", async () => {
    const { owner, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);

    const tooEarly = await reimburse(owner, note);
    assert.equal(tooEarly.status, 400, "une note en attente ne se rembourse pas");

    await approve(owner, note);
    const res = await reimburse(owner, note);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "reimbursed");
    assert.equal(res.body.reimbursedBy.name, "Manager");
    assert.ok(res.body.reimbursedAt);

    const twice = await reimburse(owner, note);
    assert.equal(twice.status, 400);

    const list = await ctx.api
      .get("/api/expenses?status=reimbursed")
      .set(auth(employees[0].token));
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);

    const undo = await reimburse(owner, note, { reimbursed: false });
    assert.equal(undo.status, 200);
    assert.equal(undo.body.status, "approved");
    assert.equal(undo.body.reimbursedAt, null);
  });

  it("l'employé ne peut ni marquer sa note remboursée, ni la modifier ensuite", async () => {
    const { owner, employees } = await createCompany(1);
    const emp = employees[0];
    const note = await createExpense(emp.token);
    await approve(owner, note);

    const denied = await reimburse(emp, note);
    assert.equal(denied.status, 403);

    await reimburse(owner, note);
    const edit = await ctx.api
      .patch(`/api/expenses/${note._id}`)
      .set(auth(emp.token))
      .send({ title: "Autre" });
    assert.equal(edit.status, 400);
  });

  it("un manager rembourse les employés, pas un autre manager ni lui-même", async () => {
    const { owner, employees } = await createCompany(3);
    const [m1, m2, emp] = employees;
    await promoteToManager(owner, m1);
    await promoteToManager(owner, m2);

    const empNote = await createExpense(emp.token);
    await approve(m1, empNote);
    assert.equal((await reimburse(m1, empNote)).status, 200);

    const m2Note = await createExpense(m2.token);
    await approve(owner, m2Note);
    assert.equal((await reimburse(m1, m2Note)).status, 403);

    const ownNote = await createExpense(m1.token);
    await approve(owner, ownNote);
    assert.equal((await reimburse(m1, ownNote)).status, 403);
    assert.equal((await reimburse(owner, ownNote)).status, 200);
  });

  it("solo et patron marquent leurs propres notes", async () => {
    const solo = await createSolo();
    const soloNote = await createExpense(solo.token);
    assert.equal((await reimburse(solo, soloNote)).status, 200);

    const { owner } = await createCompany(0);
    const ownerNote = await createExpense(owner.token);
    assert.equal(ownerNote.status, "approved");
    assert.equal((await reimburse(owner, ownerNote)).status, 200);
  });

  it("une autre entreprise n'y a pas accès", async () => {
    const acme = await createCompany(1);
    const other = await createCompany(0);
    const note = await createExpense(acme.employees[0].token);
    await approve(acme.owner, note);
    assert.equal((await reimburse(other.owner, note)).status, 403);
  });

  it("l'export filtre et affiche les notes remboursées", async () => {
    const { owner, employees } = await createCompany(1);
    const a = await createExpense(employees[0].token, { title: "Train" });
    const b = await createExpense(employees[0].token, { title: "Hôtel" });
    await approve(owner, a);
    await approve(owner, b);
    await reimburse(owner, a);

    const res = await ctx.api
      .get("/api/expenses/export?format=csv&status=reimbursed")
      .set(auth(owner.token));
    assert.equal(res.status, 200);
    const lines = res.text.replace(/^\uFEFF/, "").trim().split("\r\n");
    assert.equal(lines.length, 2);
    assert.match(lines[0], /Remboursée le;Remboursée par/);
    assert.match(lines[1], /Train;.*;Remboursée;/);

    const approved = await ctx.api
      .get("/api/expenses/export?format=csv")
      .set(auth(owner.token));
    const approvedLines = approved.text.trim().split("\r\n");
    assert.equal(approvedLines.length, 2, "par défaut : approuvées, donc à rembourser");
    assert.match(approvedLines[1], /Hôtel/);
  });
});

describe("Remboursement groupé", () => {
  const bulk = (who, ids) =>
    ctx.api.post("/api/expenses/reimburse").set(auth(who.token)).send({ ids });

  it("rembourse les notes autorisées et liste celles ignorées", async () => {
    const { owner, employees } = await createCompany(1);
    const emp = employees[0];
    const a = await createExpense(emp.token, { amount: 10 });
    const b = await createExpense(emp.token, { amount: 15.5 });
    const pending = await createExpense(emp.token, { amount: 99 });
    await approve(owner, a);
    await approve(owner, b);

    const other = await createCompany(1);
    const foreign = await createExpense(other.employees[0].token);
    await approve(other.owner, foreign);

    const res = await bulk(owner, [a._id, b._id, pending._id, foreign._id, a._id]);
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 2);
    assert.equal(res.body.total, 25.5);
    assert.ok(res.body.expenses.every((e) => e.status === "reimbursed" && e.reimbursedBy?.name));
    assert.equal(res.body.skipped.length, 2);

    const again = await bulk(owner, [a._id]);
    assert.equal(again.body.count, 0, "déjà remboursée");
  });

  it("un employé ne rembourse rien en groupe", async () => {
    const { owner, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);
    await approve(owner, note);
    const res = await bulk(employees[0], [note._id]);
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 0);
  });

  it("refuse une liste vide ou invalide", async () => {
    const user = await createSolo();
    assert.equal((await bulk(user, [])).status, 400);
    assert.equal((await bulk(user, ["pas-un-id"])).status, 400);
    assert.equal((await bulk(user, "x")).status, 400);
  });
});
