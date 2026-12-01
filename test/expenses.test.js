// Notes de frais : cloisonnement entre comptes et entreprises, justificatifs, validation.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  setupTestApp,
  ctx,
  auth,
  createSolo,
  createCompany,
  createExpense,
  receiptFile,
  promoteToManager,
  markEmailVerified,
} from "./helpers.js";

setupTestApp();

const get = (token, url) => ctx.api.get(url).set(auth(token));

describe("Création d'une note", () => {
  it("refuse un justificatif dans un format non autorisé", async () => {
    const user = await createSolo();
    const res = await ctx.api
      .post("/api/expenses")
      .set(auth(user.token))
      .field("title", "X")
      .field("amount", "10")
      .field("date", "2026-11-20")
      .attach("receipt", Buffer.from("<script>alert(1)</script>"), {
        filename: "page.html",
        contentType: "text/html",
      });
    assert.equal(res.status, 400);
  });

  it("une note d'employé attend la validation", async () => {
    const { employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);
    assert.equal(String(note.user), employees[0].id);
    assert.equal(note.status, "pending");
  });

  it("un employé ne peut pas créer de note au nom d'un collègue", async () => {
    const { employees } = await createCompany(2);
    const [a, b] = employees;
    const res = await ctx.api
      .post("/api/expenses")
      .set(auth(a.token))
      .field("title", "X")
      .field("amount", "10")
      .field("date", "2026-11-20")
      .field("userId", b.id);
    assert.equal(res.status, 403);
  });

  it("un manager ne peut pas créer de note pour un employé d'une autre entreprise", async () => {
    const acme = await createCompany(0);
    const other = await createCompany(1);
    const res = await ctx.api
      .post("/api/expenses")
      .set(auth(acme.manager.token))
      .field("title", "X")
      .field("amount", "10")
      .field("date", "2026-11-20")
      .field("userId", other.employees[0].id);
    assert.equal(res.status, 403);
  });

  it("le patron crée sa propre note, validée d'office", async () => {
    const { owner } = await createCompany(0);
    const note = await createExpense(owner.token);
    assert.equal(String(note.user), owner.id);
    assert.equal(note.status, "approved");
  });

  it("un manager crée sa propre note, en attente du patron", async () => {
    const { owner, employees } = await createCompany(1);
    const manager = await promoteToManager(owner, employees[0]);
    const note = await createExpense(manager.token, { userId: manager.id });
    assert.equal(String(note.user), manager.id);
    assert.equal(note.status, "pending");
  });

  it("un manager crée une note pour un employé, pas pour un autre manager", async () => {
    const { owner, employees } = await createCompany(3);
    const [m1, m2, emp] = employees;
    await promoteToManager(owner, m1);
    await promoteToManager(owner, m2);

    const forEmployee = await createExpense(m1.token, { userId: emp.id });
    assert.equal(forEmployee.status, "approved");

    const res = await ctx.api
      .post("/api/expenses")
      .set(auth(m1.token))
      .field("title", "X")
      .field("amount", "10")
      .field("date", "2026-11-20")
      .field("userId", m2.id);
    assert.equal(res.status, 400);

    // le patron, lui, peut en créer une pour un manager
    const byOwner = await createExpense(owner.token, { userId: m2.id });
    assert.equal(byOwner.status, "approved");
  });

  it("n'enregistre pas le justificatif si la note est refusée", async () => {
    const { employees } = await createCompany(2);
    const before = fs.existsSync("uploads") ? fs.readdirSync("uploads").length : 0;
    const res = await ctx.api
      .post("/api/expenses")
      .set(auth(employees[0].token))
      .field("title", "X")
      .field("amount", "10")
      .field("date", "2026-11-20")
      .field("userId", employees[1].id)
      .attach("receipt", Buffer.from("%PDF-1.4"), { filename: "t.pdf", contentType: "application/pdf" });
    assert.equal(res.status, 403);
    const after = fs.existsSync("uploads") ? fs.readdirSync("uploads").length : 0;
    assert.equal(after, before);
  });
});

describe("Cloisonnement des notes", () => {
  it("un compte solo ne voit ni ne lit les notes d'un autre", async () => {
    const a = await createSolo();
    const b = await createSolo();
    const note = await createExpense(b.token, { receipt: true });

    const list = await get(a.token, "/api/expenses");
    assert.equal(list.body.length, 0);
    assert.equal((await get(a.token, `/api/expenses/${note._id}`)).status, 403);
    assert.equal((await get(a.token, `/api/expenses/${note._id}/receipt`)).status, 403);
    assert.equal((await get(a.token, `/api/audit/expenses/${note._id}`)).status, 403);
  });

  it("un employé ne voit que ses propres notes", async () => {
    const { employees } = await createCompany(2);
    const [a, b] = employees;
    await createExpense(a.token);
    const noteB = await createExpense(b.token, { receipt: true });

    const list = await get(a.token, "/api/expenses");
    assert.equal(list.body.length, 1);
    assert.equal((await get(a.token, `/api/expenses/${noteB._id}`)).status, 403);
    assert.equal((await get(a.token, `/api/expenses/${noteB._id}/receipt`)).status, 403);
    assert.equal((await get(a.token, `/api/audit/expenses/${noteB._id}`)).status, 403);
  });

  it("le manager voit les notes de son entreprise, pas celles d'une autre", async () => {
    const acme = await createCompany(1);
    const other = await createCompany(1);
    const ours = await createExpense(acme.employees[0].token, { receipt: true });
    const theirs = await createExpense(other.employees[0].token, { receipt: true });

    const list = await get(acme.manager.token, "/api/expenses");
    assert.deepEqual(list.body.map((e) => e._id), [ours._id]);

    assert.equal((await get(acme.manager.token, `/api/expenses/${ours._id}`)).status, 200);
    assert.equal((await get(acme.manager.token, `/api/expenses/${theirs._id}`)).status, 403);
    assert.equal((await get(acme.manager.token, `/api/expenses/${theirs._id}/receipt`)).status, 403);
  });

  it("une note solo reste invisible pour un manager d'entreprise", async () => {
    const solo = await createSolo();
    const { manager } = await createCompany(0);
    const note = await createExpense(solo.token);
    assert.equal((await get(manager.token, `/api/expenses/${note._id}`)).status, 403);
  });
});

describe("Justificatifs", () => {
  it("sert le fichier au propriétaire et au manager, sans cache", async () => {
    const { manager, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token, { receipt: true });

    for (const token of [employees[0].token, manager.token]) {
      const res = await get(token, `/api/expenses/${note._id}/receipt`);
      assert.equal(res.status, 200);
      assert.match(res.headers["content-type"], /application\/pdf/);
      assert.match(res.headers["cache-control"], /no-store/);
    }
  });

  it("refuse l'accès sans jeton", async () => {
    const user = await createSolo();
    const note = await createExpense(user.token, { receipt: true });
    assert.equal((await ctx.api.get(`/api/expenses/${note._id}/receipt`)).status, 401);
  });
});

describe("Suppression d'une note", () => {
  it("un autre compte ne peut pas supprimer la note", async () => {
    const { employees } = await createCompany(2);
    const note = await createExpense(employees[1].token, { receipt: true });
    const res = await ctx.api.delete(`/api/expenses/${note._id}`).set(auth(employees[0].token));
    assert.equal(res.status, 403);
    assert.ok(fs.existsSync(receiptFile(note)));
  });

  it("le propriétaire supprime sa note en attente et son justificatif", async () => {
    const { employees } = await createCompany(1);
    const note = await createExpense(employees[0].token, { receipt: true });
    const res = await ctx.api.delete(`/api/expenses/${note._id}`).set(auth(employees[0].token));
    assert.equal(res.status, 200);
    assert.ok(!fs.existsSync(receiptFile(note)));
  });

  it("en entreprise, une note déjà validée ne peut plus être supprimée", async () => {
    const { manager, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);
    await ctx.api.patch(`/api/expenses/${note._id}/approve`).set(auth(manager.token));
    const res = await ctx.api.delete(`/api/expenses/${note._id}`).set(auth(employees[0].token));
    assert.equal(res.status, 400);
  });

  it("un compte solo supprime sa note même validée", async () => {
    const user = await createSolo();
    const note = await createExpense(user.token, { receipt: true }); // solo : validée d'office
    assert.equal(note.status, "approved");
    const res = await ctx.api.delete(`/api/expenses/${note._id}`).set(auth(user.token));
    assert.equal(res.status, 200);
    assert.ok(!fs.existsSync(receiptFile(note)));
  });
});

describe("Validation et refus", () => {
  const approve = (token, id) => ctx.api.patch(`/api/expenses/${id}/approve`).set(auth(token));
  const reject = (token, id, reason) =>
    ctx.api.patch(`/api/expenses/${id}/reject`).set(auth(token)).send({ reason });

  it("un employé ne peut ni valider ni refuser", async () => {
    const { employees } = await createCompany(2);
    const note = await createExpense(employees[1].token);
    assert.equal((await approve(employees[0].token, note._id)).status, 403);
    assert.equal((await reject(employees[0].token, note._id)).status, 403);
    assert.equal((await approve(employees[1].token, note._id)).status, 403);
  });

  it("un manager ne peut pas valider la note d'une autre entreprise", async () => {
    const acme = await createCompany(0);
    const other = await createCompany(1);
    const note = await createExpense(other.employees[0].token);
    assert.equal((await approve(acme.manager.token, note._id)).status, 403);
    assert.equal((await reject(acme.manager.token, note._id)).status, 403);
  });

  it("un compte solo ne peut pas utiliser la validation", async () => {
    const a = await createSolo();
    const { employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);
    assert.equal((await approve(a.token, note._id)).status, 400);
  });

  it("le manager valide une note une seule fois", async () => {
    const { manager, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);

    const res = await approve(manager.token, note._id);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "approved");
    assert.equal(String(res.body.validatedBy), manager.id);

    assert.equal((await approve(manager.token, note._id)).status, 400);
    assert.equal((await reject(manager.token, note._id)).status, 400);
  });

  it("le refus enregistre le motif et apparaît dans l'historique", async () => {
    const { manager, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token);

    const res = await reject(manager.token, note._id, "Ticket illisible");
    assert.equal(res.status, 200);
    assert.equal(res.body.rejectionReason, "Ticket illisible");

    const audit = await get(employees[0].token, `/api/audit/expenses/${note._id}`);
    assert.deepEqual(
      audit.body.map((l) => l.action),
      ["expense.created", "expense.rejected"]
    );
  });
});

describe("Envoi par email", () => {
  it("réservé au manager en mode entreprise", async () => {
    const { employees } = await createCompany(1);
    const res = await ctx.api
      .post("/api/expenses/email")
      .set(auth(employees[0].token))
      .send({ to: "compta@test.fr" });
    assert.equal(res.status, 403);
  });

  it("refuse une adresse invalide", async () => {
    const user = await createSolo();
    await markEmailVerified(user);
    const res = await ctx.api
      .post("/api/expenses/email")
      .set(auth(user.token))
      .send({ to: "pas-un-email" });
    assert.equal(res.status, 400);
  });
});

describe("Validation des notes de managers par le patron", () => {
  it("un manager ne valide ni ne refuse la note d'un autre manager ; le patron oui", async () => {
    const { owner, employees } = await createCompany(2);
    const [m1, m2] = employees;
    await promoteToManager(owner, m1);
    await promoteToManager(owner, m2);
    const note = await createExpense(m1.token);
    assert.equal(note.status, "pending");

    const approve = (token) => ctx.api.patch(`/api/expenses/${note._id}/approve`).set(auth(token));
    const reject = (token) =>
      ctx.api.patch(`/api/expenses/${note._id}/reject`).set(auth(token)).send({ reason: "Non" });

    assert.equal((await approve(m2.token)).status, 403);
    assert.equal((await reject(m2.token)).status, 403);
    assert.equal((await approve(m1.token)).status, 403);
    assert.equal((await approve(owner.token)).status, 200);
  });

  it("un manager valide toujours les notes des employés", async () => {
    const { owner, employees } = await createCompany(2);
    const [m, emp] = employees;
    await promoteToManager(owner, m);
    const note = await createExpense(emp.token);
    assert.equal(
      (await ctx.api.patch(`/api/expenses/${note._id}/approve`).set(auth(m.token))).status,
      200
    );
  });

  it("un manager ne supprime pas la note en attente d'un autre manager", async () => {
    const { owner, employees } = await createCompany(2);
    const [m1, m2] = employees;
    await promoteToManager(owner, m1);
    await promoteToManager(owner, m2);
    const note = await createExpense(m1.token);
    assert.equal((await ctx.api.delete(`/api/expenses/${note._id}`).set(auth(m2.token))).status, 403);
  });

  it("le patron modifie et supprime ses propres notes validées d'office", async () => {
    const { owner } = await createCompany(0);
    const note = await createExpense(owner.token);
    const upd = await ctx.api
      .patch(`/api/expenses/${note._id}`)
      .set(auth(owner.token))
      .send({ amount: 20 });
    assert.equal(upd.status, 200);
    assert.equal(upd.body.status, "approved");
    assert.equal((await ctx.api.delete(`/api/expenses/${note._id}`).set(auth(owner.token))).status, 200);
  });
});
