// Export des notes : CSV / PDF, périmètre, filtres, email avec pièces jointes.
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  setupTestApp,
  ctx,
  auth,
  createSolo,
  createCompany,
  createExpense,
  markEmailVerified,
} from "./helpers.js";
import { testOutbox } from "../services/mail.service.js";

setupTestApp();

const exportReq = (token, query = "") =>
  ctx.api
    .get(`/api/expenses/export${query}`)
    .set(auth(token))
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });

const csvLines = (res) => res.body.toString("utf8").replace(/^\uFEFF/, "").trim().split("\r\n");

const approve = (lead, note) =>
  ctx.api.patch(`/api/expenses/${note._id}/approve`).set(auth(lead.token));

describe("Export CSV", () => {
  it("solo : toutes ses notes, format Excel FR, filtre de période", async () => {
    const user = await createSolo("Alice");
    await createExpense(user.token, { title: "Taxi", amount: 12.5, date: "2026-10-15" });
    await createExpense(user.token, { title: "Hôtel; Lyon", amount: 89, date: "2026-11-03" });
    await createExpense(user.token, { title: "=HYPERLINK(1)", amount: 5, date: "2026-11-30" });

    const all = await exportReq(user.token, "?format=csv");
    assert.equal(all.status, 200);
    assert.match(all.headers["content-type"], /text\/csv/);
    assert.match(all.headers["content-disposition"], /notes-de-frais\.csv/);
    assert.equal(all.body[0], 0xef, "BOM UTF-8");
    const lines = csvLines(all);
    assert.equal(lines.length, 4);
    assert.match(lines[0], /^Date;Titre;Catégorie;Montant \(EUR\);Statut;Description/);
    assert.ok(lines.some((l) => l.includes('"Hôtel; Lyon"') && l.includes(";89,00;")));
    assert.ok(lines.some((l) => l.includes("'=HYPERLINK(1)")), "formule neutralisée");

    const nov = await exportReq(user.token, "?format=csv&dateFrom=2026-11-01&dateTo=2026-11-30");
    assert.equal(nov.status, 200);
    assert.match(nov.headers["content-disposition"], /notes-de-frais_2026-11-01_2026-11-30\.csv/);
    assert.equal(csvLines(nov).length, 3, "le dernier jour est inclus");
  });

  it("refuse des filtres invalides", async () => {
    const user = await createSolo();
    for (const q of [
      "?format=xls",
      "?dateFrom=2026-13-01",
      "?dateFrom=01/11/2026",
      "?dateFrom=2026-11-30&dateTo=2026-11-01",
      "?status=paid",
    ]) {
      const res = await exportReq(user.token, q);
      assert.equal(res.status, 400, q);
    }
  });

  it("entreprise : notes approuvées par défaut, avec employé et nom de l'entreprise", async () => {
    const { owner, employees } = await createCompany(1);
    const emp = employees[0];
    const a = await createExpense(emp.token, { title: "Train", amount: 40 });
    await createExpense(emp.token, { title: "Repas", amount: 20 });
    await approve(owner, a);

    const res = await exportReq(owner.token, "?format=csv");
    assert.equal(res.status, 200);
    const lines = csvLines(res);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /;Employé;Email;/);
    assert.match(lines[1], /Train/);
    assert.match(lines[1], /Employé 1/);

    const all = await exportReq(owner.token, "?format=csv&status=all");
    assert.equal(csvLines(all).length, 3);

    const pending = await exportReq(owner.token, "?format=csv&status=pending");
    assert.equal(csvLines(pending).length, 2);
    assert.match(csvLines(pending)[1], /Repas/);
  });

  it("un employé ne peut pas exporter ; une autre entreprise ne voit rien de la première", async () => {
    const acme = await createCompany(1);
    const other = await createCompany(0);
    const note = await createExpense(acme.employees[0].token);
    await approve(acme.owner, note);

    const denied = await exportReq(acme.employees[0].token, "?format=csv");
    assert.equal(denied.status, 403);

    const res = await exportReq(other.owner.token, "?format=csv&status=all");
    assert.equal(res.status, 200);
    assert.equal(csvLines(res).length, 1, "en-tête seul");
  });
});

describe("Export PDF", () => {
  it("génère un PDF", async () => {
    const user = await createSolo();
    await createExpense(user.token, { title: "Péage", amount: 7.3 });
    const res = await exportReq(user.token, "?format=pdf");
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "application/pdf");
    assert.equal(res.body.subarray(0, 5).toString(), "%PDF-");
  });
});

describe("Export par email", () => {
  beforeEach(() => {
    testOutbox.length = 0;
  });

  it("joint CSV + PDF + justificatifs, avec le nom de l'entreprise et la période", async () => {
    const { owner, employees } = await createCompany(1);
    const note = await createExpense(employees[0].token, { receipt: true, date: "2026-11-10" });
    await approve(owner, note);
    await markEmailVerified(owner);
    testOutbox.length = 0;

    const res = await ctx.api
      .post("/api/expenses/email")
      .set(auth(owner.token))
      .send({ to: "compta@test.fr", dateFrom: "2026-11-01", dateTo: "2026-11-30" });
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 1);

    const mail = testOutbox.at(-1);
    assert.equal(mail.to, "compta@test.fr");
    assert.match(mail.subject, /ACME/);
    assert.match(mail.text, /Entreprise : ACME/);
    assert.match(mail.text, /Du 01\/11\/2026 au 30\/11\/2026/);
    const names = mail.attachments.map((a) => a.filename);
    assert.deepEqual(names.slice(0, 2), [
      "notes-de-frais_2026-11-01_2026-11-30.csv",
      "notes-de-frais_2026-11-01_2026-11-30.pdf",
    ]);
    assert.equal(names.length, 3, "le justificatif est joint");
  });

  it("refuse une sélection vide", async () => {
    const user = await createSolo();
    await markEmailVerified(user);
    testOutbox.length = 0;
    await createExpense(user.token, { date: "2026-10-01" });
    const res = await ctx.api
      .post("/api/expenses/email")
      .set(auth(user.token))
      .send({ to: "compta@test.fr", dateFrom: "2026-11-01" });
    assert.equal(res.status, 400);
    assert.equal(testOutbox.length, 0);
  });
});
