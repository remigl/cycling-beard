// Noms de lieux saisis manuellement dans le Google Doc "notes".
// Les deux champs sont facultatifs, sur une ligne chacun.
export function parseNoteSections(text) {
  const clean = (text || "").replace(/\r/g, "");
  const sections = { description: "", lodging: "", thanks: "", startOverride: "", endOverride: "" };
  const map = [
    ["description", /^\s*description\s*:?\s*(.*)$/i],
    ["lodging", /^\s*(?:h[ée]bergement|logement|camping)\s*:?\s*(.*)$/i],
    ["thanks", /^\s*(?:remerciements?|merci)\s*:?\s*(.*)$/i],
  ];
  let current = null;
  for (const line of clean.split("\n")) {
    // Une ligne explicite avec ":" évite de confondre le récit et un champ.
    const manual = line.match(/^\s*(d[ée]part|arriv[ée]e)\s*:\s*(.*?)\s*$/i);
    if (manual) {
      const field = /^d/i.test(manual[1]) ? "startOverride" : "endOverride";
      sections[field] = manual[2].trim();
      continue;
    }
    let matched = false;
    for (const [key, re] of map) {
      const m = line.match(re);
      if (m) {
        current = key;
        const inline = (m[1] || "").trim();
        if (inline) sections[current] += inline + "\n";
        matched = true;
        break;
      }
    }
    if (!matched && current) sections[current] += line + "\n";
  }
  return sections;
}

export function resolveStageNames({ startCity, endCity, titleRaw, noteTitle, noteLocation, startOverride, endOverride }) {
  const manualStart = (startOverride || "").trim();
  const manualEnd = (endOverride || "").trim();
  const start = manualStart || startCity || null;
  const end = manualEnd || endCity || null;
  if (!manualStart && !manualEnd) {
    return { startCity: start, endCity: end, title: noteTitle || titleRaw, location: noteLocation || titleRaw };
  }
  // Pour l'autre extrémité, le nom GPX reste prioritaire ; en l'absence de
  // géocodage on peut reprendre un titre de dossier qui contient deux lieux.
  const slugCities = titleRaw.split(" → ");
  const from = start || (slugCities.length === 2 ? slugCities[0] : "");
  const to = end || (slugCities.length === 2 ? slugCities[1] : "");
  const title = [from, to].filter(Boolean).join(" → ");
  return {
    startCity: start,
    endCity: end,
    title,
    location: noteLocation || title,
    // Les libellés choisis par l'auteur ne sont pas translittérés par l'enrichissement.
    manualPlaceNames: { startCity: Boolean(manualStart), endCity: Boolean(manualEnd), location: !noteLocation },
  };
}
