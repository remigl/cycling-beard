import test from "node:test";
import assert from "node:assert/strict";
import { parseNoteSections, resolveStageNames } from "../stage-names.js";

const original = { startCity: "Ville GPS A", endCity: "Ville GPS B", titleRaw: "Ancien A → Ancien B", noteTitle: null, noteLocation: null };
test("anciens documents et champs vides gardent le comportement initial", () => {
  const s = parseNoteSections("Description\nUne belle journée\nHébergement : Camping\nRemerciements\nÀ tous les cyclistes");
  assert.equal(s.description.trim(), "Une belle journée");
  assert.equal(s.lodging.trim(), "Camping");
  assert.equal(s.thanks.trim(), "À tous les cyclistes");
  assert.deepEqual(resolveStageNames(original), { startCity: "Ville GPS A", endCity: "Ville GPS B", title: "Ancien A → Ancien B", location: "Ancien A → Ancien B" });
  assert.deepEqual(resolveStageNames({ ...original, ...parseNoteSections("Départ :  \nArrivée :") }), resolveStageNames(original));
});
test("champs en haut ou en bas, accents et espaces, sans polluer le récit", () => {
  const s = parseNoteSections("Départ :  Île de Ré\nDescription\nArrivée tardive au camping.\nArrivée : La Rochelle\nEncore une ligne.\nHébergement : Camping");
  assert.equal(s.startOverride, "Île de Ré");
  assert.equal(s.endOverride, "La Rochelle");
  assert.equal(s.description.trim(), "Arrivée tardive au camping.\nEncore une ligne.");
  assert.equal(s.lodging.trim(), "Camping");
  const withoutAccent = parseNoteSections("depart: 東京\r\nARRIVEE : Kyoto");
  assert.equal(withoutAccent.startOverride, "東京");
  assert.equal(withoutAccent.endOverride, "Kyoto");
});
test("un seul nom ou les deux remplacent le titre et les libellés, pas l'autre détection", () => {
  const both = resolveStageNames({ ...original, startOverride: "Nantes", endOverride: "Saint-Nazaire" });
  assert.equal(both.title, "Nantes → Saint-Nazaire");
  assert.equal(both.location, both.title);
  assert.equal(both.startCity, "Nantes");
  assert.equal(both.endCity, "Saint-Nazaire");
  const one = resolveStageNames({ ...original, startOverride: "Nantes" });
  assert.equal(one.title, "Nantes → Ville GPS B");
  assert.equal(one.endCity, "Ville GPS B");
  assert.deepEqual(one.manualPlaceNames, { startCity: true, endCity: false, location: true });
  const last = resolveStageNames({ ...original, endOverride: "Bordeaux", noteLocation: "Gironde" });
  assert.equal(last.title, "Ville GPS A → Bordeaux");
  assert.equal(last.location, "Gironde");
  assert.equal(last.manualPlaceNames.location, false);
});
test("si le géocodage manque, le titre de dossier peut fournir l'autre nom", () => {
  const r = resolveStageNames({ ...original, endCity: null, startOverride: "Nantes" });
  assert.equal(r.title, "Nantes → Ancien B");
  assert.equal(r.endCity, null);
});
test("une correction effacée revient aux noms automatiques", () => {
  const s = parseNoteSections("Départ : Lyon\nDépart :\nArrivée :");
  assert.deepEqual(resolveStageNames({ ...original, ...s }), resolveStageNames(original));
});
