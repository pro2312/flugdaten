'use strict';
/* FlugDatenErfassung – Flugbuch für Modellflugzeuge.
   Alle Daten liegen in der IndexedDB auf dem Gerät. Wetterdaten: Open-Meteo.com */

const KATEGORIEN = ['Segler', 'Nurflügel', 'Motorflugzeug', 'Hubschrauber', 'Gleitschirm', 'Drohne'];
const LISTEN = ['pilots', 'modelle', 'fluege'];
const WIND_GUELTIG_MS = 60 * 60 * 1000;   // ältere Winddaten gelten nicht mehr als "aktuell"
const WIND_NEU_MS = 15 * 60 * 1000;

const S = {
  pilots: [], modelle: [], fluege: [], config: {},
  tab: 'fluege', zeitraum: 'monat', uPilot: '', windModell: '',
  heute: null, windFehler: '', windLaedt: false,
  jahr: '', suche: '', anzahl: 100
};

const $ = sel => document.querySelector(sel);

/* ---------- Datenbank ---------- */
let db;
function dbOeffnen() {
  return new Promise((ok, fehler) => {
    const anfrage = indexedDB.open('FlugDatenErfassung', 1);
    anfrage.onupgradeneeded = () => {
      [...LISTEN, 'config'].forEach(n => anfrage.result.createObjectStore(n, { keyPath: 'id' }));
    };
    anfrage.onsuccess = () => ok(anfrage.result);
    anfrage.onerror = () => fehler(anfrage.error);
  });
}
function transaktion(speicher, arbeit) {
  return new Promise((ok, fehler) => {
    const t = db.transaction(speicher, 'readwrite');
    t.oncomplete = () => ok();
    t.onerror = t.onabort = () => fehler(t.error);
    arbeit(t);
  });
}
function alleLesen(name) {
  return new Promise((ok, fehler) => {
    const a = db.transaction(name).objectStore(name).getAll();
    a.onsuccess = () => ok(a.result);
    a.onerror = () => fehler(a.error);
  });
}
async function datenLaden() {
  for (const n of LISTEN) S[n] = await alleLesen(n);
  S.config = (await alleLesen('config'))[0] || { id: 'config' };
}
/** Speichert und merkt sich die Änderungszeit (fürs Zusammenführen zweier Geräte).
    ergaenzung: automatisch nachgetragene Werte zählen nicht als Änderung. */
async function speichern(name, obj, ergaenzung) {
  const i = S[name].findIndex(x => x.id === obj.id), alt = S[name][i];
  const ohneWind = x => inhalt({ ...x, wind: null });
  const geaendert = alt && (ergaenzung || ohneWind(alt) === ohneWind(obj)) ? alt.geaendert : Date.now();
  const neu = { ...obj, geaendert };
  await transaktion([name], t => t.objectStore(name).put(neu));
  if (i < 0) S[name].push(neu); else S[name][i] = neu;
  syncPlanen();
}
async function loeschen(name, id) {
  const config = { ...S.config, id: 'config', geloescht: { ...S.config.geloescht, [id]: Date.now() } };
  await transaktion([name, 'config'], t => { t.objectStore(name).delete(id); t.objectStore('config').put(config); });
  S[name] = S[name].filter(x => x.id !== id);
  S.config = config;
  syncPlanen();
}
async function configSpeichern(teil) {
  const neu = { ...S.config, ...teil, id: 'config' };
  await transaktion(['config'], t => t.objectStore('config').put(neu));
  S.config = neu;
}

/* ---------- Hilfsfunktionen ---------- */
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const neueId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
const zwei = n => String(n).padStart(2, '0');
const tagText = d => `${d.getFullYear()}-${zwei(d.getMonth() + 1)}-${zwei(d.getDate())}`;
const heuteText = () => tagText(new Date());
const uhrText = d => `${zwei(d.getHours())}:${zwei(d.getMinutes())}`;
const minuten = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const flugMinuten = f => minuten(f.bis) - minuten(f.von);
const dauerText = min => min >= 60 ? `${Math.floor(min / 60)} h ${zwei(min % 60)} min` : `${min} min`;
const datumText = (iso, lang) => new Date(iso + 'T12:00:00').toLocaleDateString('de-DE',
  lang ? { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' } : { day: '2-digit', month: '2-digit', year: 'numeric' });
const zahlText = (v, einheit) => v == null ? '–' : `${v.toLocaleString('de-DE', { maximumFractionDigits: 1 })}${einheit ? ' ' + einheit : ''}`;
const kmh = v => v == null ? '–' : String(Math.round(v));
/** Nur das, was zu einem Flug gespeichert wird. */
const ortKurz = o => o ? { name: o.name, lat: o.lat, lon: o.lon } : null;
const modellVon = id => S.modelle.find(m => m.id === id);
const pilotVon = id => S.pilots.find(p => p.id === id);
const nachName = (a, b) => a.name.localeCompare(b.name, 'de');
const neuesteZuerst = (a, b) => (b.datum + b.von).localeCompare(a.datum + a.von);
const summe = liste => liste.reduce((s, f) => s + flugMinuten(f), 0);
const bildHtml = m => m && m.bild
  ? `<img class="bild" src="${esc(m.bild)}" alt="">`
  : `<span class="bild">${esc((m?.name || '?').charAt(0).toUpperCase())}</span>`;

/** Liest "16", "930", "1630", "16:30" oder "16.30" als "HH:MM". Ungültig oder leer => ''. */
function zeitLesen(text) {
  const t = String(text).trim();
  const teile = t.match(/^(\d{1,2})\s*[:.,hH ]\s*(\d{2})$/) || t.match(/^(\d{1,2})(\d{2})$/) || t.match(/^(\d{1,2})()$/);
  if (!teile) return '';
  const h = Number(teile[1]), m = Number(teile[2] || 0);
  return h < 24 && m < 60 ? `${zwei(h)}:${zwei(m)}` : '';
}

/** Liest "1,5" oder "1.5". Leer => null, ungültig => NaN. */
function zahlLesen(text) {
  let t = String(text).trim();
  if (!t) return null;
  if (/^[1-9]\d{0,2}(\.\d{3})+(,\d+)?$/.test(t)) t = t.replace(/\./g, '');   // 2.450 => 2450
  t = t.replace(',', '.');
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

let meldungTimer;
function meldung(text) {
  const el = $('#meldung');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(meldungTimer);
  meldungTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

function frage(text, jaText = 'OK', mitAbbruch = true) {
  return new Promise(ok => {
    const el = document.createElement('div');
    el.className = 'frage';
    el.innerHTML = `<div role="alertdialog"><p>${esc(text)}</p><div class="knopfreihe">
      ${mitAbbruch ? '<button type="button" class="knopf zweit" data-a="0">Abbrechen</button>' : ''}
      <button type="button" class="knopf" data-a="1">${esc(jaText)}</button></div></div>`;
    el.addEventListener('click', e => {
      const a = e.target.dataset.a;
      if (a === undefined) return;
      el.remove();
      ok(a === '1');
    });
    document.body.append(el);
  });
}

/** Öffnet ein bildschirmfüllendes Formular. onFertig liefert false, wenn es offen bleiben soll. */
function blatt(titel, html, onFertig, fertigText = 'Sichern') {
  const el = document.createElement('div');
  el.className = 'blatt';
  el.innerHTML = `<div class="blattkopf">
      <button type="button" class="zu">${onFertig ? 'Abbrechen' : 'Schließen'}</button><h2>${esc(titel)}</h2>
      ${onFertig ? `<button type="button" class="fertig">${esc(fertigText)}</button>` : '<span></span>'}
    </div><form class="blattinhalt" novalidate>${html}</form>`;
  const schliessen = () => { el.remove(); if (!$('.blatt')) document.body.style.overflow = ''; };
  el.querySelector('.zu').onclick = schliessen;
  const fertig = el.querySelector('.fertig');
  const absenden = async () => {
    if (!fertig || fertig.disabled) return;
    fertig.disabled = true;
    try {
      if (await onFertig() !== false) { schliessen(); render(); }
    } catch (e) {
      console.error(e);
      await frage('Speichern fehlgeschlagen: ' + (e?.message || e), 'OK', false);
    } finally { fertig.disabled = false; }
  };
  if (fertig) fertig.onclick = absenden;
  el.querySelector('form').onsubmit = e => { e.preventDefault(); absenden(); };
  el.querySelector('form').addEventListener('input', () => el.querySelector('.fehler')?.remove());
  $('#blaetter').append(el);
  document.body.style.overflow = 'hidden';
  return { el, schliessen, q: s => el.querySelector(s) };
}
function formFehler(b, text) {
  let f = b.q('.fehler');
  if (!f) { f = document.createElement('div'); f.className = 'fehler'; b.q('form').prepend(f); }
  f.textContent = text;
  b.q('form').scrollTop = 0;
  return false;
}

/* ---------- Wind ---------- */
async function holeJson(url) {
  const abbruch = new AbortController();
  const timer = setTimeout(() => abbruch.abort(), 8000);
  try {
    const antwort = await fetch(url, { signal: abbruch.signal });
    if (!antwort.ok) throw new Error(antwort.status === 400 ? 'Für dieses Datum gibt es keine Winddaten.' : `Wetterdienst meldet Fehler ${antwort.status}.`);
    return await antwort.json();
  } catch (e) {
    if (e.name === 'AbortError' || e instanceof TypeError) throw new Error('Wetterdienst nicht erreichbar (Internet prüfen).');
    throw e;
  } finally { clearTimeout(timer); }
}
const ortSchluessel = o => o ? `${o.lat.toFixed(3)},${o.lon.toFixed(3)}` : '';
function windUrl(ort, extra) {
  const p = new URLSearchParams({
    latitude: ort.lat.toFixed(4), longitude: ort.lon.toFixed(4),
    hourly: 'wind_speed_10m,wind_gusts_10m,wind_direction_10m',
    timezone: 'auto', timeformat: 'unixtime', wind_speed_unit: 'kmh', ...extra
  });
  return 'https://api.open-meteo.com/v1/forecast?' + p;
}
function stunden(json) {
  const h = json.hourly || {};
  return (h.time || []).map((t, i) => ({
    zeit: t * 1000,
    mittel: h.wind_speed_10m?.[i] ?? null,
    boe: h.wind_gusts_10m?.[i] ?? null,
    richtung: h.wind_direction_10m?.[i] ?? null,
    temp: h.temperature_2m?.[i] ?? null,
    taupunkt: h.dew_point_2m?.[i] ?? null,
    wolken: h.cloud_cover?.[i] ?? null,
    regenW: h.precipitation_probability?.[i] ?? null,
    cape: h.cape?.[i] ?? null
  }));
}

/** Winddaten von heute, nur wenn sie zu Tag und Flugplatz passen und höchstens eine Stunde alt sind. */
function windHeute() {
  const w = S.heute;
  if (!w || w.tag !== heuteText() || w.ort !== ortSchluessel(S.config.ort) || Date.now() - w.geladen > WIND_GUELTIG_MS) return null;
  return w;
}

let windLauf = 0;
async function windLaden(erzwingen) {
  const ort = S.config.ort;
  if (!ort) return;
  const w = windHeute();
  if (!erzwingen && w && Date.now() - w.geladen < WIND_NEU_MS) return;
  if (!erzwingen && S.windLaedt) return;
  const lauf = ++windLauf;
  S.windLaedt = true;
  render();
  try {
    const tag = heuteText();
    const json = await holeJson(windUrl(ort, {
      current: 'wind_speed_10m,wind_gusts_10m,wind_direction_10m',
      hourly: 'wind_speed_10m,wind_gusts_10m,wind_direction_10m,temperature_2m,dew_point_2m,cloud_cover,precipitation_probability,cape',
      daily: 'sunrise,sunset', forecast_days: 1
    }));
    if (lauf !== windLauf) return;
    const c = json.current || {};
    S.heute = {
      tag, ort: ortSchluessel(ort), geladen: Date.now(),
      jetzt: { mittel: c.wind_speed_10m ?? null, boe: c.wind_gusts_10m ?? null, richtung: c.wind_direction_10m ?? null },
      stunden: stunden(json),
      auf: (json.daily?.sunrise?.[0] ?? 0) * 1000,
      unter: (json.daily?.sunset?.[0] ?? 0) * 1000
    };
    S.windFehler = '';
  } catch (e) {
    if (lauf !== windLauf) return;
    S.windFehler = e.message;
  }
  S.windLaedt = false;
  render();
}

/** Höchster Mittelwind und höchste Böe während eines Fluges. */
async function windFuerFlug(datum, von, bis, flugOrt) {
  const ort = flugOrt?.lat != null ? flugOrt : S.config.ort;
  if (!ort) throw new Error('Kein Standort bestimmt (erste Seite: „Standort bestimmen“).');
  const json = await holeJson(windUrl(ort, { start_date: datum, end_date: datum }));
  const stunde = 3600000;
  const start = Math.floor(new Date(`${datum}T${von}:00`).getTime() / stunde) * stunde;
  const ende = Math.ceil(new Date(`${datum}T${bis}:00`).getTime() / stunde) * stunde;
  const passend = stunden(json).filter(s => s.zeit >= start && s.zeit <= ende);
  const hoechster = feld => {
    const werte = passend.map(s => s[feld]).filter(v => v != null);
    return werte.length ? Math.max(...werte) : null;
  };
  const mittel = hoechster('mittel'), boe = hoechster('boe');
  if (mittel == null && boe == null) throw new Error('Für diese Zeit gibt es keine Winddaten.');
  return { mittel, boe, ort: ort.name };
}

/** Verglichen wird nur der normale Wind (Mittelwind). Böen werden lediglich angezeigt.
    rot: über dem Limit, gruen: eingehalten, grau: unbekannt */
function bewerte(wind, limit) {
  if (limit == null || wind?.mittel == null) return 'grau';
  return wind.mittel > limit ? 'rot' : 'gruen';
}
const warnt = status => status === 'rot';

function modellWind(m) {
  if (m.maxWind == null) return { status: 'grau', text: 'Kein Windlimit eingetragen' };
  const w = windHeute();
  if (!w) return { status: 'grau', text: 'Keine aktuellen Winddaten' };
  const status = bewerte(w.jetzt, m.maxWind);
  if (status === 'rot') return { status, text: `⚠️ Wind ${kmh(w.jetzt.mittel)} km/h über Limit ${zahlText(m.maxWind)}` };
  if (status === 'grau') return { status, text: 'Winddaten unvollständig' };
  const spaeter = w.stunden.find(s => s.zeit > Date.now() && s.zeit <= w.unter && warnt(bewerte(s, m.maxWind)));
  if (spaeter) return { status, text: `Jetzt OK, ab ${uhrText(new Date(spaeter.zeit))} Uhr über Limit` };
  return { status, text: `Wind OK (Limit ${zahlText(m.maxWind)} km/h)` };
}
const statusHtml = s => `<span class="status ${s.status}">${esc(s.text)}</span>`;
const RICHTUNGEN = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
const richtungText = g => g == null ? '–' : RICHTUNGEN[Math.round(g / 45) % 8];

/* ---------- Flugzeiten im Jahr ---------- */
const RAND_STUNDEN = 2;   // Abstand zu Sonnenaufgang und Sonnenuntergang
/* bis = letzter Tag des Zeitraums (MM-TT) */
const ZEITRAEUME = [
  { bis: '03-31', art: 'fenster', zeit: '01.01. – 31.03.' },
  { bis: '07-15', art: 'verbot', zeit: '01.04. – 15.07.' },
  { bis: '09-30', art: 'frei', zeit: '16.07. – 30.09.' },
  { bis: '12-31', art: 'fenster', zeit: '01.10. – 31.12.' }
];
const REGELTEXT = {
  fenster: `Start frühestens ${RAND_STUNDEN} Stunden nach Sonnenaufgang*, Landung spätestens ${RAND_STUNDEN} Stunden vor Sonnenuntergang* (*Sonderregel Naturschutz Land Niedersachsen)`,
  verbot: 'Flugverbot durch Brut- und Setzzeit',
  frei: 'Keine weiteren Einschränkungen (Flugbetrieb und Flugzeiten im Rahmen der aktuellen Flugordnung)'
};
const zeitraumVon = datum => ZEITRAEUME.find(z => datum.slice(5) <= z.bis);

/** Sonnenauf- und -untergang (Näherung der Sonnenstandsgleichung, wird ohne Internet berechnet). */
function sonne(datum, lat, lon) {
  const rad = Math.PI / 180;
  const [j, m, t] = datum.split('-').map(Number);
  const n = Date.UTC(j, m - 1, t, 12) / 86400000 + 2440587.5 - 2451545;
  const mittag = n - lon / 360;
  const M = (357.5291 + 0.98560028 * mittag) % 360;
  const C = 1.9148 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 0.0003 * Math.sin(3 * M * rad);
  const laenge = (M + C + 282.9372) % 360;
  const durchgang = 2451545 + mittag + 0.0053 * Math.sin(M * rad) - 0.0069 * Math.sin(2 * laenge * rad);
  const sinD = Math.sin(laenge * rad) * Math.sin(23.4397 * rad);
  const cosW = (Math.sin(-0.833 * rad) - Math.sin(lat * rad) * sinD) / (Math.cos(lat * rad) * Math.sqrt(1 - sinD * sinD));
  if (cosW < -1 || cosW > 1) return null;   // Polartag oder Polarnacht
  const w = Math.acos(cosW) / rad / 360;
  const alsDatum = jd => new Date((jd - 2440587.5) * 86400000);
  return { auf: alsDatum(durchgang - w), unter: alsDatum(durchgang + w) };
}

/** Erlaubtes Zeitfenster eines Tages, auf ganze Minuten zur sicheren Seite gerundet. */
function flugfenster(datum, flugOrt) {
  const ort = flugOrt?.lat != null ? flugOrt : S.config.ort;
  const s = ort && sonne(datum, ort.lat, ort.lon);
  if (!s) return null;
  const min = 60000, rand = RAND_STUNDEN * 3600000;
  return {
    auf: uhrText(s.auf), unter: uhrText(s.unter),
    von: uhrText(new Date(Math.ceil((s.auf.getTime() + rand) / min) * min)),
    bis: uhrText(new Date(Math.floor((s.unter.getTime() - rand) / min) * min))
  };
}

/** Prüft Tag und Zeiten eines Fluges. verstoss ist leer, wenn nichts dagegen spricht. */
/** Gilt die Flugordnung hier? Nur am eingetragenen Flugplatz. Ohne Flugplatz oder Standort gilt sie vorsichtshalber immer. */
function ausserhalbPlatz(flugOrt) {
  const p = S.config.platz, ort = flugOrt?.lat != null ? flugOrt : S.config.ort;
  if (!p || ort?.lat == null) return null;
  const abstand = entfernungMeter(p, ort);
  return abstand > p.radius ? abstand : null;
}
const abstandText = m => m >= 1000 ? `${(m / 1000).toLocaleString('de-DE', { maximumFractionDigits: 1 })} km` : `${Math.round(m)} m`;
function pruefeRegel(datum, von, bis, ort) {
  const weit = ausserhalbPlatz(ort);
  if (weit != null) return { status: 'grau', verstoss: '', ausserhalb: true, titel: `Nicht am Flugplatz ${S.config.platz.name}`, text: `Die Flugzeitregeln und das Flugverbot gelten nur dort. Hier ${abstandText(weit)} entfernt: keine Einschränkung.` };
  const z = zeitraumVon(datum);
  if (z.art === 'verbot') return { status: 'rot', verstoss: 'Flugverbot', titel: '⛔ FLUGVERBOT – Brut- und Setzzeit', text: `Vom ${z.zeit} darf nicht geflogen werden.` };
  if (z.art === 'frei') return { status: 'gruen', verstoss: '', titel: 'Keine weiteren Einschränkungen', text: 'Flugbetrieb und Flugzeiten im Rahmen der aktuellen Flugordnung.' };
  const f = flugfenster(datum, ort);
  if (!f) return { status: 'grau', verstoss: '', titel: 'Eingeschränkte Flugzeiten', text: `${REGELTEXT.fenster}. Tippe auf „Standort bestimmen“, damit die Uhrzeiten berechnet werden.` };
  const fehler = [];
  if (von && von < f.von) fehler.push(`Start ${von} vor ${f.von} Uhr`);
  if (von && von > f.bis) fehler.push(`Start ${von} nach ${f.bis} Uhr`);
  if (bis && bis > f.bis) fehler.push(`Landung ${bis} nach ${f.bis} Uhr`);
  if (bis && bis < f.von) fehler.push(`Landung ${bis} vor ${f.von} Uhr`);
  const text = `Erlaubt ${f.von} – ${f.bis} Uhr (Sonne ${f.auf} – ${f.unter} Uhr)`;
  return fehler.length
    ? { status: 'rot', verstoss: 'Außerhalb der Flugzeit', titel: '⛔ Außerhalb der erlaubten Flugzeit', text: `${fehler.join(', ')}. ${text}` }
    : { status: 'gruen', verstoss: '', titel: von || bis ? 'Innerhalb der erlaubten Flugzeit' : `Erlaubt ${f.von} – ${f.bis} Uhr`, text };
}
const regelHtml = (r, vorsatz = '') => `<div class="hinweis ${r.status}"><strong>${esc(vorsatz + r.titel)}</strong>${esc(r.text)}</div>`;

/** Hinweis für den heutigen Tag. */
function regelHeute() {
  const heute = heuteText(), r = pruefeRegel(heute), f = flugfenster(heute);
  if (r.ausserhalb || zeitraumVon(heute).art !== 'fenster' || !f) return regelHtml(r, r.status === 'rot' ? '' : 'Heute: ');
  const jetzt = uhrText(new Date());
  const lage = jetzt < f.von ? ['gelb', `Jetzt noch kein Start – erst ab ${f.von} Uhr`]
    : jetzt > f.bis ? ['rot', `⛔ Flugzeit für heute beendet (seit ${f.bis} Uhr)`]
    : ['gruen', `Jetzt erlaubt – Landung bis ${f.bis} Uhr`];
  return regelHtml({ status: lage[0], titel: lage[1], text: `Heute ${f.von} – ${f.bis} Uhr (Sonne ${f.auf} – ${f.unter} Uhr)` });
}

/* ---------- Ansichten ---------- */
/** Grobe Thermikschätzung aus Vorhersagewerten (keine Messung): Bodenerwärmung, Sonne, Labilität, Wolkenbasis. */
function thermik(s) {
  if (s.temp == null || s.wolken == null) return null;
  const spread = s.taupunkt == null ? null : s.temp - s.taupunkt;
  const basis = spread != null && spread > 0 ? Math.round(spread * 125 / 50) * 50 : null;
  if (s.regenW >= 60) return { stufe: 0, text: 'Regen', basis };
  const punkte = (s.temp >= 10) + (s.temp >= 18) + (s.wolken <= 40) + (s.wolken <= 70) + (s.cape >= 100) + (s.cape >= 400) + (spread != null && spread >= 5);
  const stufe = punkte <= 2 ? 0 : punkte <= 4 ? 1 : punkte <= 6 ? 2 : 3;
  return { stufe, text: ['keine', 'mäßig', 'gut', 'stark'][stufe], basis, gewitter: s.cape >= 1000 };
}
const TITEL = { fluege: 'Flüge', modelle: 'Modelle', wind: 'Wind heute', uebersicht: 'Übersicht', mehr: 'Mehr' };

function sicherungsHinweis() {
  if (!S.fluege.length) return '';
  const letzte = S.config.letzteSicherung;
  const tage = letzte ? Math.floor((new Date(heuteText() + 'T12:00:00') - new Date(letzte + 'T12:00:00')) / 86400000) : null;
  if (tage !== null && tage < 30) return '';
  return `<button type="button" class="hinweis gelb" data-tab="mehr"><strong>💾 Datensicherung fällig</strong>${tage === null ? 'Noch nie gesichert.' : `Die letzte Sicherung ist ${tage} Tage alt.`} Antippen zum Sichern.</button>`;
}
function windBanner() {
  const betroffen = S.modelle.map(m => modellWind(m).status).filter(warnt);
  if (!betroffen.length) return '';
  const w = windHeute().jetzt;
  return `<button type="button" class="hinweis rot" data-tab="wind"><strong>⚠️ Windlimit überschritten bei ${betroffen.length} ${betroffen.length === 1 ? 'Modell' : 'Modellen'}</strong>
    Jetzt ${kmh(w.mittel)} km/h, Böen ${kmh(w.boe)} km/h. Antippen für Details.</button>`;
}

/* ---------- Hauptseite: wer fliegt + Tabelle ---------- */
const SEITE = 100;
const aktiverPilot = () => pilotVon(S.config.aktiverPilot)?.id ?? '';

/** Modell, mit dem der Timer startet: die Auswahl, sonst das zuletzt benutzte. */
const aktivesModell = () => modellVon(S.config.aktivesModell) ?? modellVon(S.config.letztesModell) ?? [...S.modelle].sort(nachName)[0];
/** Pilot für den Timer: die Auswahl; bei nur einem Piloten dieser. */
const timerPilot = () => aktiverPilot() || (S.pilots.length === 1 ? S.pilots[0].id : '');

function werFliegtHtml() {
  const gewaehlt = aktiverPilot(), heute = heuteText(), jahr = heute.slice(0, 4);
  const anzahl = l => `${l.length} ${l.length === 1 ? 'Flug' : 'Flüge'} · ${dauerText(summe(l))}`;
  const t = S.config.timer;
  const ort = t ? t.ort : S.config.ort;
  const ortZeile = `<div class="ortzeile"><span>📍 <strong>${ort ? esc(ort.name) : 'Standort noch nicht bestimmt'}</strong></span>
    ${t ? '' : '<button type="button" class="knopf zweit" data-akt="gps">Standort bestimmen</button>'}</div>`;
  let oben;
  if (t) {
    oben = `<div class="leise">Es fliegt</div><p class="pilotname">${esc(pilotVon(t.pilotId)?.name ?? '?')}</p>
      <div>mit <strong>${esc(modellVon(t.modellId)?.name ?? '?')}</strong> seit ${uhrText(new Date(t.start))} Uhr</div>
      ${t.akkus?.length ? `<div class="leise">Akku: ${esc(t.akkus.map(id => modellVon(t.modellId)?.akkus?.find(a => a.id === id)?.name).filter(Boolean).join(', '))}</div>` : ''}
      <div id="stoppuhr" class="stoppuhr" role="timer">${stoppuhrText(t.start)}</div><div id="timerHinweis">${timerHinweis(t)}</div>
      <button type="button" class="timerknopf stop" data-akt="timerstop">STOP</button>
      <button type="button" class="verwerfen" data-akt="timerweg">Zeitmessung verwerfen</button>`;
  } else {
    const modell = aktivesModell(), pilot = timerPilot();
    oben = `<label>Wer fliegt?<select id="aktiverPilot"><option value="">Alle Piloten</option>${[...S.pilots].sort(nachName).map(p =>
        `<option value="${esc(p.id)}" ${p.id === gewaehlt ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}<option value="neu">+ Neuer Pilot …</option></select></label>
      ${modell ? `<label>Mit welchem Flugzeug?<select id="aktivesModell">${[...S.modelle].sort(nachName).map(m =>
        `<option value="${esc(m.id)}" ${m.id === modell.id ? 'selected' : ''}>${esc(m.name)} (${esc(m.kategorie)})</option>`).join('')}</select></label>
        ${statusHtml(modellWind(modell))}
        ${modell.akkus?.length ? `<div class="akkuwahl"><div class="leise">Welcher Akku?</div>${akkuChips(modell, akkuAuswahl(modell.id), 'akkuwahl-box')}</div>` : ''}` : ''}
      <button type="button" class="timerknopf start" data-akt="timerstart" ${pilot && modell ? '' : 'disabled'}>START</button>
      ${!modell ? '<div class="leise">Lege zuerst unter „Modelle“ ein Flugzeug an.</div>' : !pilot ? '<div class="leise">Zum Starten oben einen Piloten wählen.</div>' : ''}`;
  }
  let unten;
  if (gewaehlt) {
    const eigene = S.fluege.filter(f => f.pilotId === gewaehlt);
    unten = `<div>Heute: <strong>${anzahl(eigene.filter(f => f.datum === heute))}</strong></div>
      <div>${jahr}: <strong>${anzahl(eigene.filter(f => f.datum.startsWith(jahr)))}</strong></div>`;
  } else {
    const heutige = S.fluege.filter(f => f.datum === heute).sort(neuesteZuerst);
    unten = heutige.length
      ? `<div class="leise">Heute geflogen:</div>${gruppen(heutige, f => f.pilotId).map(g => {
          const modelle = [...new Set(heutige.filter(f => f.pilotId === g.k).map(f => modellVon(f.modellId)?.name ?? '?'))];
          return `<div class="heute"><strong>${esc(pilotVon(g.k)?.name ?? 'Unbekannt')}</strong><span>${g.anzahl} ${g.anzahl === 1 ? 'Flug' : 'Flüge'} · ${dauerText(g.min)} · ${esc(modelle.join(', '))}</span></div>`;
        }).join('')}`
      : '<div class="leise">Heute ist noch kein Flug eingetragen.</div>';
  }
  const vonHand = '<button type="button" class="knopf zweit breit vonhand" data-akt="neuerflug">Flug von Hand eintragen</button>';
  return `<div class="karte werfliegt">${ortZeile}${oben}${vonHand}<div class="bilanz">${unten}</div></div>`;
}

/* ---------- Timer ---------- */
function stoppuhrText(start) {
  const s = Math.max(0, Math.floor((Date.now() - start) / 1000));
  const h = Math.floor(s / 3600);
  return `${h ? h + ':' : ''}${zwei(Math.floor(s / 60) % 60)}:${zwei(s % 60)}`;
}
/** Zeigt während des Flugs, bis wann gelandet sein muss. */
function timerHinweis(t) {
  const start = new Date(t.start), jetzt = new Date();
  const r = pruefeRegel(tagText(start), uhrText(start), uhrText(jetzt), t.ort);
  if (r.verstoss) return regelHtml(r);
  if (r.ausserhalb) return '';
  const f = zeitraumVon(heuteText()).art === 'fenster' && flugfenster(heuteText(), t.ort);
  return f ? `<div class="hinweis gruen"><strong>Landung bis ${f.bis} Uhr</strong></div>` : '';
}
function timerAnzeigen() {
  const t = S.config.timer, uhr = $('#stoppuhr');
  if (!t || !uhr) return;
  uhr.textContent = stoppuhrText(t.start);
  const html = timerHinweis(t), ziel = $('#timerHinweis');
  if (ziel.dataset.html !== html) { ziel.dataset.html = html; ziel.innerHTML = html; }
}

let timerBeschaeftigt = false;
async function timerAktion(arbeit) {
  if (timerBeschaeftigt) return;   // verhindert doppelte Einträge bei zweimaligem Tippen
  timerBeschaeftigt = true;
  try { await arbeit(); }
  catch (e) { console.error(e); await frage('Das hat nicht geklappt: ' + (e?.message || e), 'OK', false); }
  finally { timerBeschaeftigt = false; render(); }
}

const timerStarten = () => timerAktion(async () => {
  const pilotId = timerPilot(), m = aktivesModell();
  if (S.config.timer || !pilotId || !m) return;
  const warnungen = [];
  const jetzt = new Date(), regel = pruefeRegel(tagText(jetzt), uhrText(jetzt), '');
  if (regel.verstoss) warnungen.push(`${regel.titel}\n${regel.text}`);
  const wind = modellWind(m);
  if (warnt(wind.status)) warnungen.push(`${wind.text} km/h`);
  if (warnungen.length && !await frage(`${warnungen.join('\n\n')}\n\nTimer trotzdem starten?`, 'Starten')) return;
  await configSpeichern({ timer: { pilotId, modellId: m.id, start: Date.now(), ort: ortKurz(S.config.ort), akkus: akkuAuswahl(m.id) }, aktiverPilot: S.config.aktiverPilot, aktivesModell: m.id });
});

const timerVerwerfen = () => timerAktion(async () => {
  if (await frage('Zeitmessung verwerfen? Es wird kein Flug eingetragen.', 'Verwerfen')) await configSpeichern({ timer: null });
});

const timerStoppen = () => {
  const ende = Date.now();   // Zeitpunkt des Tippens zählt
  return timerAktion(async () => {
    const t = S.config.timer;
    if (!t) return;
    const start = new Date(t.start), stop = new Date(ende);
    const datum = tagText(start), von = uhrText(start);
    let bis = uhrText(stop);
    if (tagText(stop) !== datum || ende <= t.start) {
      // Über Mitternacht (meist: STOP vergessen) oder Uhr verstellt: von Hand prüfen lassen.
      await frage('Der Timer lief über Mitternacht oder die Uhrzeit wurde verstellt. Bitte trage die Landezeit selbst ein und tippe auf „Sichern“.', 'Weiter', false);
      flugFormular(null, { pilotId: t.pilotId, modellId: t.modellId, datum, von, bis: '', ort: t.ort, akkus: t.akkus || [], ausTimer: true });
      return;
    }
    if (ende - t.start < 60000) {
      if (!await frage(`Es wurden nur ${Math.floor((ende - t.start) / 1000)} Sekunden gestoppt.\n\nTrotzdem als Flug mit 1 Minute eintragen?`, 'Eintragen')) {
        if (await frage('Zeitmessung verwerfen?\n\nBei „Abbrechen“ läuft der Timer weiter.', 'Verwerfen')) await configSpeichern({ timer: null });
        return;
      }
    }
    if (minuten(bis) <= minuten(von)) {
      const n = Math.min(minuten(von) + 1, 23 * 60 + 59);
      bis = `${zwei(Math.floor(n / 60))}:${zwei(n % 60)}`;
    }
    const akkus = (t.akkus || []).filter(id => modellVon(t.modellId)?.akkus?.some(a => a.id === id));
    const flug = { id: neueId(), pilotId: t.pilotId, modellId: t.modellId, datum, von, bis, notiz: '', wind: null, ort: t.ort ?? null, ...(akkus.length ? { akkus } : {}), geaendert: Date.now() };
    const config = { ...S.config, timer: null, letzterPilot: t.pilotId, letztesModell: t.modellId };
    // Flug eintragen und Timer beenden in einem Schritt, damit nichts verloren geht oder doppelt entsteht.
    await transaktion(['fluege', 'config'], tx => { tx.objectStore('fluege').put(flug); tx.objectStore('config').put(config); });
    syncPlanen();
    S.fluege.push(flug); S.config = config; S.jahr = datum.slice(0, 4); S.suche = '';
    const regel = pruefeRegel(datum, von, bis, flug.ort);
    meldung(`Flug eingetragen: ${von}–${bis} (${dauerText(flugMinuten(flug))})`);
    windNachtragen(flug);
    if (regel.verstoss) frage(`${regel.titel}\n${regel.text}\n\nDer Flug wurde eingetragen.`, 'OK', false);
  });
};

/** Ergänzt die Winddaten, sobald der Wetterdienst antwortet. Ohne Internet bleibt der Flug ohne Wind. */
async function windNachtragen(flug) {
  try {
    const wind = await windFuerFlug(flug.datum, flug.von, flug.bis, flug.ort);
    const f = S.fluege.find(x => x.id === flug.id), m = f && modellVon(f.modellId);
    if (!m || f.wind || f.datum !== flug.datum || f.von !== flug.von || f.bis !== flug.bis || f.modellId !== flug.modellId) return;
    await speichern('fluege', { ...f, wind: { ...wind, limit: m.maxWind } }, true);
    const status = bewerte(wind, m.maxWind);
    if (warnt(status)) meldung(`⚠️ Wind ${kmh(wind.mittel)} km/h über dem Limit von „${m.name}“`);
    if (!$('.blatt')) render();
  } catch (e) { console.warn('Wind nicht nachgetragen:', e.message); }
}

const tabellenJahr = () => S.jahr || heuteText().slice(0, 4);

const STICHWORTE = ['Thermik gut', 'Thermik schwach', 'Training', 'Wettbewerb', 'Neuer Akku', 'Technikproblem', 'Harte Landung', 'Außenlandung'];

function tabellenFluege() {
  const jahr = tabellenJahr(), pilot = aktiverPilot(), suche = S.suche.trim().toLowerCase();
  return S.fluege.filter(f => {
    if (pilot && f.pilotId !== pilot) return false;
    if (jahr !== 'alle' && !f.datum.startsWith(jahr)) return false;
    if (!suche) return true;
    return [pilotVon(f.pilotId)?.name, modellVon(f.modellId)?.name, modellVon(f.modellId)?.kategorie, datumText(f.datum), f.ort?.name, f.notiz, ...(f.stichworte || [])]
      .join(' ').toLowerCase().includes(suche);
  }).sort(neuesteZuerst);
}

const flugTelemetrie = f => !!(f.telemetrieId && modellVon(f.modellId)?.telemetrie?.some(t => t.id === f.telemetrieId));

function tabelleHtml() {
  const liste = tabellenFluege(), alle = tabellenJahr() === 'alle';
  if (!liste.length) return '<p class="leer">Keine passenden Flüge.</p>';
  const zeilen = liste.slice(0, S.anzahl).map(f => {
    const wind = bewerte(f.wind, f.wind?.limit);
    const regel = pruefeRegel(f.datum, f.von, f.bis, f.ort).verstoss;
    const zeichen = (regel ? `<span title="${esc(regel)}">⛔</span>` : '') + (warnt(wind) ? '<span title="Windlimit überschritten">⚠️</span>' : '') + (flugTelemetrie(f) ? '<span title="Telemetrie vorhanden">📈</span>' : '');
    return `<tr data-flug="${esc(f.id)}" tabindex="0"><td>${esc(f.datum.slice(8, 10))}.${esc(f.datum.slice(5, 7))}.${alle ? esc(f.datum.slice(2, 4)) : ''}${zeichen ? `<div>${zeichen}</div>` : ''}</td>
      <td>${esc(pilotVon(f.pilotId)?.name ?? '?')}</td><td>${esc(modellVon(f.modellId)?.name ?? '?')}${f.ort?.name ? `<small>${esc(f.ort.name)}</small>` : ''}${f.stichworte?.length ? `<small>🏷 ${esc(f.stichworte.join(', '))}</small>` : ''}</td>
      <td>${esc(f.von)}<br>${esc(f.bis)}</td><td>${flugMinuten(f)}</td></tr>`;
  }).join('');
  const rest = liste.length - S.anzahl;
  return `<p class="summe"><strong>${liste.length}</strong> ${liste.length === 1 ? 'Flug' : 'Flüge'} · <strong>${dauerText(summe(liste))}</strong></p>
    <table class="fluege"><thead><tr><th>Tag</th><th>Pilot</th><th>Flugzeug</th><th>Von<br>Bis</th><th>Min.</th></tr></thead><tbody>${zeilen}</tbody></table>
    ${rest > 0 ? `<button type="button" class="knopf zweit breit" data-akt="mehrzeigen">Weitere anzeigen (${rest})</button>` : ''}
    <p class="leise">Zeile antippen zum Ändern. ⛔ Flugverbot bzw. außerhalb der Flugzeit · ⚠️ Windlimit überschritten</p>`;
}

function ansichtFluege() {
  if (!S.fluege.length) {
    return `${werFliegtHtml()}<p class="leer">Noch keine Flüge erfasst.<br>${S.modelle.length ? 'Starte den Timer oder trage einen Flug von Hand ein.' : 'Lege zuerst unter „Modelle“ ein Flugzeug an.'}</p>`;
  }
  const aktuell = heuteText().slice(0, 4);
  const jahre = [...new Set([aktuell, ...S.fluege.map(f => f.datum.slice(0, 4))])].sort().reverse();
  const jahr = tabellenJahr();
  return `${werFliegtHtml()}<h2>Alle Eintragungen</h2>
    <div class="filter"><select id="jahr" aria-label="Jahr">${jahre.map(j => `<option ${j === jahr ? 'selected' : ''}>${esc(j)}</option>`).join('')}<option value="alle" ${jahr === 'alle' ? 'selected' : ''}>Alle Jahre</option></select>
    <input id="suche" type="search" placeholder="Suchen …" aria-label="Suchen" autocomplete="off" value="${esc(S.suche)}"></div>
    <div id="tabelle">${tabelleHtml()}</div>`;
}

/* ---------- Telemetrie (Liniendiagramm) ---------- */
const sekText = s => s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
const messwert = v => v === 0 ? '0' : (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)).replace('.', ',');
const TEL_STANDARD = ['Alt(m)', 'VSpd(m/s)', 'TRSS', 'A3(V)', 'A2(V)'];

/** Liest ein Sender-Protokoll (CSV von EdgeTX/OpenTX). Konstante und nicht numerische Spalten entfallen. */
function telemetrieEinlesen(text, dateiname) {
  const zeilen = text.replace(/^﻿/, '').split(/\r?\n/).filter(z => z.trim());
  if (zeilen.length < 3) throw new Error('Die Datei enthält keine Messwerte.');
  if (zeilen.length > 120000) throw new Error('Die Datei ist zu groß (mehr als 120000 Zeilen).');
  const trenner = (zeilen[0].match(/;/g) || []).length > (zeilen[0].match(/,/g) || []).length ? ';' : ',';
  const kopf = zeilen[0].split(trenner).map(x => x.trim().replace(/^"|"$/g, ''));
  const iZeit = kopf.indexOf('Time'), iDatum = kopf.indexOf('Date');
  if (iZeit < 0) throw new Error('Keine Spalte „Time“ gefunden. Das ist keine Telemetrie-Datei aus dem Sender (EdgeTX/OpenTX).');
  const zeilenWerte = zeilen.slice(1).map(z => z.split(trenner).map(x => x.trim().replace(/^"|"$/g, '')));
  let versatz = 0, vorher = -1;
  const zeiten = [], reihen = [];
  for (const r of zeilenWerte) {
    const [h, m, s] = (r[iZeit] || '').split(':').map(Number);
    let t = h * 3600 + m * 60 + s;
    if (!Number.isFinite(t)) continue;
    if (t + versatz < vorher - 1) versatz += 86400;     // über Mitternacht
    t += versatz; vorher = t;
    zeiten.push(t); reihen.push(r);
  }
  if (reihen.length < 3) throw new Error('Die Datei enthält keine gültigen Zeitangaben.');
  const dauer = zeiten.at(-1) - zeiten[0];
  const k = Math.max(1, Math.ceil(reihen.length / 2000));     // höchstens ~2000 Punkte je Kurve (Mittelwerte)
  const kanaele = {};
  for (let j = 0; j < kopf.length && Object.keys(kanaele).length < 40; j++) {
    if (j === iZeit || j === iDatum || !kopf[j]) continue;
    const w = reihen.map(r => Number(r[j]));
    if (w.filter(Number.isFinite).length < w.length * 0.9) continue;   // z. B. Schalterstellungen als Text
    const ok = w.map(v => Number.isFinite(v) ? v : 0);
    const min = Math.min(...ok), max = Math.max(...ok);
    if (min === max) continue;                                          // unverändert: nichts zu zeigen
    const punkte = [];
    for (let i = 0; i < ok.length; i += k) { const teil = ok.slice(i, i + k); punkte.push(Math.round(teil.reduce((a, b) => a + b, 0) / teil.length * 100) / 100); }
    kanaele[kopf[j]] = { w: punkte, min, max, mittel: Math.round(ok.reduce((a, b) => a + b, 0) / ok.length * 100) / 100 };
  }
  if (!Object.keys(kanaele).length) throw new Error('In der Datei gibt es keine veränderlichen Messwerte.');
  const datum = iDatum >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(reihen[0][iDatum]) ? reihen[0][iDatum] : '';
  return { id: neueId(), name: dateiname.replace(/\.[^.]+$/, '').slice(0, 80) || 'Telemetrie', datum, start: (reihen[0][iZeit] || '').slice(0, 8), dauer: Math.round(dauer * 10) / 10, kanaele };
}

/** Wertebereich eines Diagramms: die 0 ist immer enthalten. */
function diaBereich(w) {
  let lo = Math.min(0, ...w), hi = Math.max(0, ...w);
  if (lo === hi) hi = lo + 1;
  const rand = (hi - lo) * 0.06;
  return [lo < 0 ? lo - rand : 0, hi > 0 ? hi + rand : 0];
}

/** Kennzahlen aus den Rohwerten (Minimum/Maximum), nur für vorhandene Messwerte. */
const KENNZAHLEN = [
  ['Alt(m)', 'max', 'Max. Höhe', 'm'], ['VSpd(m/s)', 'max', 'Bestes Steigen', 'm/s'], ['VSpd(m/s)', 'min', 'Stärkstes Sinken', 'm/s'],
  ['A3(V)', 'min', 'Spannung A3 min.', 'V'], ['A3(V)', 'max', 'Spannung A3 max.', 'V'], ['A2(V)', 'min', 'Spannung A2 min.', 'V'],
  ['RxBt(V)', 'min', 'Empfängerakku min.', 'V'], ['Curr(A)', 'max', 'Max. Strom', 'A'], ['Capa(mAh)', 'max', 'Verbrauch', 'mAh'],
  ['TRSS', 'min', 'Empfang (TRSS) min.', ''], ['RSSI(dB)', 'min', 'Empfang (RSSI) min.', 'dB'], ['TxBat(V)', 'min', 'Senderakku min.', 'V']
];
function telKennzahlen(tel) {
  const wert = (n, art) => {
    const k = tel.kanaele[n];
    if (art !== 'min' || !n.includes('(V)')) return k[art];
    const echt = k.w.filter(v => v > 0.5);          // 0 V = Sensor aus/kein Signal, nicht der echte Tiefstwert
    return echt.length ? Math.min(...echt) : k.min;
  };
  const liste = KENNZAHLEN.filter(([n]) => tel.kanaele[n]).map(([n, art, titel, einheit]) => ({ titel, text: `${messwert(wert(n, art))}${einheit ? ' ' + einheit : ''}` }));
  return [{ titel: 'Telemetrie-Dauer', text: sekText(tel.dauer) }, ...liste];
}
const telKurz = tel => telKennzahlen(tel).slice(1, 4).map(k => `${k.titel} ${k.text}`).join(' · ');
const kennzahlenHtml = tel => `<div class="kennzahlen">${telKennzahlen(tel).map(k => `<div><small>${esc(k.titel)}</small><strong>${esc(k.text)}</strong></div>`).join('')}</div>`;
/** Zahl einer Kennzahl eines Fluges (aus zugeordneter Telemetrie) oder null. */
function flugKennzahl(f, titel) {
  const tel = f.telemetrieId && modellVon(f.modellId)?.telemetrie?.find(t => t.id === f.telemetrieId);
  const k = tel && telKennzahlen(tel).find(x => x.titel === titel);
  return k ? Number(k.text.replace(',', '.').split(' ')[0]) : null;
}
const telFlug = tid => S.fluege.find(f => f.telemetrieId === tid);
const telText = t => `${t.datum ? datumText(t.datum) + ' ' : ''}${t.start.slice(0, 5)} · ${sekText(t.dauer)}`;

/** Passenden Flug zur Telemetrie suchen: gleicher Tag, Start innerhalb von Von/Bis (±15 min). */
function telPassenderFlug(m, tel) {
  if (!tel.datum || !tel.start) return null;
  const s = minuten(tel.start.slice(0, 5));
  const kand = S.fluege.filter(f => f.modellId === m.id && f.datum === tel.datum && !f.telemetrieId && s >= minuten(f.von) - 15 && s <= minuten(f.bis || f.von) + 15);
  return kand.sort((a, b) => Math.abs(minuten(a.von) - s) - Math.abs(minuten(b.von) - s))[0] || null;
}

const TEL_REIHE = ['TRSS', 'VSpd(m/s)', 'Alt(m)', 'A2(V)', 'A3(V)'];
const TEL_FARBEN = { 'TRSS': '#8e8e93', 'VSpd(m/s)': 'var(--text)', 'Alt(m)': '#0a6cff', 'A2(V)': '#d92d20', 'A3(V)': '#ff8b8b' };
const TEL_ZUSATZ = ['#16a34a', '#f59e0b', '#9333ea', '#0891b2', '#be185d', '#65a30d', '#ea580c', '#4f46e5'];
const telName = n => n.replace(/\((.*)\)$/, ' ($1)');

/** Ein Diagramm für alle gewählten Messwerte: gemeinsame Zeitachse, jede Linie mit eigener Skala. Optional mit zweitem Flug (gestrichelt). */
function telemetrieAnzeigen(modellId, tid) {
  const m = modellVon(modellId), tel = m?.telemetrie?.find(x => x.id === tid);
  if (!tel) return;
  const alle = Object.keys(tel.kanaele);
  const haupt = TEL_REIHE.filter(n => tel.kanaele[n]), weitere = alle.filter(n => !haupt.includes(n));
  const farbe = n => TEL_FARBEN[n] || TEL_ZUSATZ[weitere.indexOf(n) % TEL_ZUSATZ.length];
  const chip = n => `<label class="akkuchip"><input type="checkbox" class="tkanal" value="${esc(n)}" ${haupt.includes(n) ? 'checked' : ''}><span><i class="swatch" style="background:${farbe(n)}"></i>${esc(telName(n))}</span></label>`;
  const fl = telFlug(tel.id);
  const andere = (m.telemetrie || []).filter(t => t.id !== tel.id).sort((a, b) => `${b.datum}${b.start}`.localeCompare(`${a.datum}${a.start}`));
  const b = blatt(tel.name, `<div class="leise" style="margin-bottom:8px">${m ? esc(m.name) + ' · ' : ''}${tel.datum ? esc(datumText(tel.datum)) + ' ' : ''}${esc(tel.start)} Uhr · Dauer ${sekText(tel.dauer)}${fl ? ` · Flug ${esc(fl.von)}–${esc(fl.bis)}` : ''}</div>
    ${kennzahlenHtml(tel)}
    <div id="tKanaele">${haupt.map(chip).join('')}</div>
    ${weitere.length ? `<details class="weitere"><summary>Weitere Messwerte (${weitere.length})</summary>${weitere.map(chip).join('')}</details>` : ''}
    <div class="karte">
      ${andere.length ? `<label class="tachse" style="display:block;margin-bottom:8px">Vergleichen mit: <select id="tVgl"><option value="">– nichts –</option>${andere.map(t => `<option value="${esc(t.id)}">${esc(telText(t))}</option>`).join('')}</select></label>` : ''}
      <div class="tleiste"><label class="tachse">Anzeigen: <select id="tSolo"></select></label>
        <label class="tachse">Skala links: <select id="tAchse"></select></label></div>
      <div class="tleiste"><span></span>
        <span><button type="button" class="knopf zweit" id="tMinus" aria-label="Herauszoomen">−</button> <button type="button" class="knopf zweit" id="tPlus" aria-label="Hineinzoomen">+</button> <button type="button" class="knopf zweit" id="tAlles">Alles</button></span></div>
      <div id="tSvg"><svg class="dia" id="tDia" viewBox="0 0 360 300" role="img" aria-label="Telemetrie-Verlauf"><defs><clipPath id="tclip"><rect x="44" y="10" width="308" height="266"/></clipPath></defs><g id="tGitter"></g><g clip-path="url(#tclip)" id="tLinien"></g><g id="tCur"></g></svg></div>
      <p id="tLeer" class="leer" hidden>Wähle oben mindestens einen Messwert.</p>
      <div id="tVglInfo" class="leise" style="margin:0 0 8px"></div>
      <div class="tleiste"><button type="button" class="knopf zweit" id="tZurueck" aria-label="Voriger Wert">‹</button><div id="tLese" class="tlese"></div><button type="button" class="knopf zweit" id="tVor" aria-label="Nächster Wert">›</button></div>
      <button type="button" class="knopf zweit breit" id="tBild" style="margin-top:6px">Diagramm als Bild speichern</button>
    </div>
    <p class="leise">Antippen zeigt die Werte an dieser Stelle (‹ › springen Wert für Wert). Zoomen: zwei Finger auseinanderziehen, am Mac Trackpad spreizen oder Strg + Mausrad, oder die Knöpfe + und −. Im Zoom mit dem Finger verschieben. Jede Linie hat ihre eigene Skala (Zahlen links gelten für die gewählte Linie). Bei langen Flügen sind die Linien geglättet, Minimum und Maximum oben stammen aus den Rohdaten.</p>`);

  const n = tel.kanaele[alle[0]].w.length, W = 360, H = 300, L = 44, R = 8, T = 10, B = 24, pb = W - L - R, ph = H - T - B;
  let vgl = null, D = tel.dauer || 1, bereich = {};
  const rng = k => bereich[k] ??= diaBereich([...tel.kanaele[k].w, ...(vgl?.kanaele[k]?.w || [])]);
  let v0 = 0, v1 = 1, curT = null, achse = haupt.includes('Alt(m)') ? 'Alt(m)' : haupt[0] || alle[0];
  const minSpan = () => Math.max(6 / Math.max(n - 1, 1) * tel.dauer / D, 0.002);
  const angehakt = () => [...b.el.querySelectorAll('.tkanal:checked')].map(x => x.value);
  let solo = '';   // leer = alle angehakten Linien, sonst nur diese eine
  const gewaehlt = () => { const g = angehakt(); return solo && g.includes(solo) ? [solo] : g; };
  const xT = f => L + (f - v0) / (v1 - v0) * pb;
  const yW = (k, v) => { const [lo, hi] = rng(k); return T + ph - (v - lo) / (hi - lo) * ph; };
  const idx = (s, k, t) => { const len = s.kanaele[k].w.length; return Math.max(0, Math.min(len - 1, Math.round(t / (s.dauer || 1) * (len - 1)))); };
  const fmtT = (t, fein) => fein ? `${t.toFixed(1).replace('.', ',')} s` : t < 60 ? `${Math.round(t)} s` : `${Math.floor(t / 60)}:${zwei(Math.round(t % 60))}`;

  function zeichnen() {
    const ang = angehakt();
    if (!ang.includes(solo)) solo = '';
    $('#tSolo').innerHTML = `<option value="">Alle gewählten Linien</option>` + ang.map(k => `<option value="${esc(k)}" ${k === solo ? 'selected' : ''}>nur ${esc(telName(k))}</option>`).join('');
    const namen = gewaehlt();
    if (solo) achse = solo; else if (!namen.includes(achse)) achse = namen[0];
    $('#tAchse').disabled = namen.length < 2;
    $('#tAchse').innerHTML = namen.map(k => `<option value="${esc(k)}" ${k === achse ? 'selected' : ''}>${esc(telName(k))}</option>`).join('');
    $('#tLeer').hidden = !!namen.length; $('#tDia').style.display = namen.length ? '' : 'none';
    $('#tVglInfo').textContent = vgl ? `Gestrichelt: Vergleich mit ${telText(vgl)}` : '';
    if (!namen.length) { cursorZeigen(); return; }
    const [lo, hi] = rng(achse);
    let gitter = [0, 1, 2, 3].map(j => lo + (hi - lo) * j / 3);
    if (lo < 0 && hi > 0) gitter = gitter.filter(v => Math.abs(v) > (hi - lo) * 0.12).concat(0);
    const hor = gitter.map(v => `<line class="${v === 0 ? 'dnull' : 'dgrid'}" x1="${L}" x2="${W - R}" y1="${yW(achse, v).toFixed(1)}" y2="${yW(achse, v).toFixed(1)}"/><text class="dtext" style="fill:${farbe(achse)};${v === 0 ? 'font-weight:700' : ''}" x="${L - 4}" y="${(yW(achse, v) + 3).toFixed(1)}" text-anchor="end">${messwert(v)}</text>`).join('');
    const spanS = (v1 - v0) * D, t0 = v0 * D, fein = spanS < 12;
    const schritt = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].find(s => spanS / s <= 6) ?? 3600;
    let ver = '';
    for (let t = Math.ceil(t0 / schritt - 1e-9) * schritt; t <= t0 + spanS + 1e-9; t += schritt) {
      const px = xT(t / D).toFixed(1);
      ver += `<line class="dgrid" x1="${px}" x2="${px}" y1="${T}" y2="${T + ph}"/><text class="dtext" x="${px}" y="${H - 7}" text-anchor="middle">${fmtT(t, fein && schritt < 5)}</text>`;
    }
    const quellen = [[tel, ''], ...(vgl ? [[vgl, ';stroke-dasharray:6 4;opacity:.7']] : [])];
    const linien = namen.map(k => quellen.map(([s, stil]) => {
      if (!s.kanaele[k]) return '';
      const w = s.kanaele[k].w, dur = s.dauer || 1;
      const a = Math.max(0, Math.floor(v0 * D / dur * (w.length - 1)) - 1), z = Math.min(w.length - 1, Math.ceil(v1 * D / dur * (w.length - 1)) + 1);
      if (a >= z) return '';
      const st = Math.max(1, Math.ceil((z - a) / 800)); let d = '';
      for (let i = a; i <= z; i += st) d += `${d ? 'L' : 'M'}${xT(i / (w.length - 1) * dur / D).toFixed(1)} ${yW(k, w[i]).toFixed(1)}`;
      return `<path class="dline" style="stroke:${farbe(k)}${stil}" d="${d}"/>`;
    }).join('')).join('');
    $('#tGitter').innerHTML = hor + ver; $('#tLinien').innerHTML = linien;   // Diagramm bleibt bestehen, damit Finger/Zeiger nicht abreißen
    cursorZeigen();
  }

  function cursorZeigen() {
    const namen = gewaehlt(), g = $('#tCur'), lese = $('#tLese');
    if (curT == null || !namen.length) { if (g) g.innerHTML = ''; lese.innerHTML = '<span class="leise">Ins Diagramm tippen</span>'; return; }
    const x = xT(curT / D), sicht = x >= L - 0.5 && x <= W - R + 0.5, t = curT;
    const wert = (s, k) => s && s.kanaele[k] && t <= s.dauer + 1e-6 ? s.kanaele[k].w[idx(s, k, t)] : null;
    if (g) g.innerHTML = sicht ? `<line class="dcur" x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${T}" y2="${T + ph}"/>` + namen.map(k => {
      const a = wert(tel, k), c = wert(vgl, k);
      return (a != null ? `<circle class="dpunkt" style="fill:${farbe(k)}" r="3.5" cx="${x.toFixed(1)}" cy="${yW(k, a).toFixed(1)}"/>` : '') + (c != null ? `<circle class="dpunkt" style="fill:none;stroke:${farbe(k)};stroke-width:1.6" r="3.5" cx="${x.toFixed(1)}" cy="${yW(k, c).toFixed(1)}"/>` : '');
    }).join('') : '';
    lese.innerHTML = `<strong>${t < 60 ? t.toFixed(1).replace('.', ',') + ' s' : `${Math.floor(t / 60)}:${zwei(Math.floor(t % 60))} min`}</strong>` + namen.map(k => {
      const a = wert(tel, k), c = wert(vgl, k);
      return `<span class="tw"><i class="swatch" style="background:${farbe(k)}"></i>${esc(telName(k))}: <strong>${a == null ? '–' : messwert(a)}</strong>${vgl ? ` <span class="leise">/ ${c == null ? '–' : messwert(c)}</span>` : ''}</span>`;
    }).join('');
  }

  const begrenzen = () => {
    const s = Math.min(1, Math.max(minSpan(), v1 - v0)); v0 = Math.min(Math.max(0, v0), 1 - s); v1 = v0 + s;
  };
  const zoomUm = (faktor, f) => {      // f: Zeitanteil, der an seiner Stelle bleibt
    const s0 = v1 - v0, s1 = Math.min(1, Math.max(minSpan(), s0 * faktor)), rel = s0 ? (f - v0) / s0 : 0.5;
    v0 = f - rel * s1; v1 = v0 + s1; begrenzen(); zeichnen();
  };
  const mitte = () => curT != null && xT(curT / D) >= L && xT(curT / D) <= W - R ? curT / D : (v0 + v1) / 2;
  const pxVon = e => { const r = $('#tDia').getBoundingClientRect(); return (e.clientX - r.left) / r.width * W; };
  const fVon = px => v0 + (px - L) / pb * (v1 - v0);
  const setzen = px => { curT = Math.min(1, Math.max(0, fVon(px))) * D; cursorZeigen(); };

  const zeiger = new Map(); let weg = 0, pinch = null;
  b.el.addEventListener('pointerdown', e => {
    if (!e.target.closest('#tDia')) return;
    $('#tDia').setPointerCapture?.(e.pointerId);
    zeiger.set(e.pointerId, { x: e.clientX, y: e.clientY, px: pxVon(e) });
    weg = 0; pinch = null;
    if (zeiger.size === 2) { const [p, q] = [...zeiger.values()]; pinch = { d: Math.hypot(p.x - q.x, p.y - q.y) || 1, v0, v1, ankerPx: (p.px + q.px) / 2 }; }
  });
  b.el.addEventListener('pointermove', e => {
    const z = zeiger.get(e.pointerId); if (!z) return;
    const alt = { ...z }; z.x = e.clientX; z.y = e.clientY; z.px = pxVon(e);
    if (zeiger.size === 2 && pinch) {
      const [p, q] = [...zeiger.values()], d = Math.hypot(p.x - q.x, p.y - q.y) || 1, s0 = pinch.v1 - pinch.v0;
      const s1 = Math.min(1, Math.max(minSpan(), s0 * pinch.d / d)), fa = pinch.v0 + (pinch.ankerPx - L) / pb * s0, px = (p.px + q.px) / 2;
      v0 = fa - (px - L) / pb * s1; v1 = v0 + s1; begrenzen(); weg = 99; zeichnen(); return;
    }
    weg += Math.abs(e.clientX - alt.x) + Math.abs(e.clientY - alt.y);
    if (weg < 6) return;
    if (v1 - v0 < 0.999) { v0 -= (z.px - alt.px) / pb * (v1 - v0); v1 = v0 + (v1 - v0); begrenzen(); zeichnen(); }
    else setzen(z.px);
  });
  const ende = e => {
    const z = zeiger.get(e.pointerId); if (!z) return;
    if (weg < 6 && zeiger.size === 1) setzen(z.px);
    zeiger.delete(e.pointerId); pinch = null;
  };
  b.el.addEventListener('pointerup', ende); b.el.addEventListener('pointercancel', ende);
  b.el.addEventListener('wheel', e => {
    if (!e.target.closest('#tDia')) return;
    if (e.ctrlKey) { e.preventDefault(); zoomUm(Math.exp(e.deltaY * 0.01), fVon(pxVon(e))); }
    else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && v1 - v0 < 0.999) { e.preventDefault(); const s = v1 - v0; v0 += e.deltaX / pb * s * 0.5; v1 = v0 + s; begrenzen(); zeichnen(); }
  }, { passive: false });
  b.el.addEventListener('change', e => {
    if (e.target.classList.contains('tkanal')) zeichnen();
    else if (e.target.id === 'tAchse') { achse = e.target.value; zeichnen(); }
    else if (e.target.id === 'tSolo') { solo = e.target.value; zeichnen(); }
    else if (e.target.id === 'tVgl') {
      vgl = andere.find(t => t.id === e.target.value) || null;
      D = Math.max(tel.dauer, vgl?.dauer ?? 0) || 1; bereich = {}; v0 = 0; v1 = 1; zeichnen();
    }
  });
  b.q('#tPlus').onclick = () => zoomUm(0.5, mitte());
  b.q('#tMinus').onclick = () => zoomUm(2, mitte());
  b.q('#tAlles').onclick = () => { v0 = 0; v1 = 1; zeichnen(); };
  const schritt1 = d => {
    const dt = tel.dauer / Math.max(n - 1, 1);
    curT = Math.max(0, Math.min(D, (curT ?? (v0 + v1) / 2 * D) + d * dt));
    const f = curT / D;
    if (f < v0 || f > v1) { const s = v1 - v0; v0 = f - s / 2; v1 = v0 + s; begrenzen(); zeichnen(); } else cursorZeigen();
  };
  b.q('#tZurueck').onclick = () => schritt1(-1);
  b.q('#tVor').onclick = () => schritt1(1);

  /** Aktuelle Ansicht als PNG (heller Hintergrund, mit Legende) speichern oder teilen. */
  b.q('#tBild').onclick = async () => {
    const quelle = $('#tDia'), namen = gewaehlt();
    if (!namen.length) return;
    const k = quelle.cloneNode(true);
    k.querySelectorAll('[style]').forEach(e => e.setAttribute('style', e.getAttribute('style').replace(/var\(--text\)/g, '#111')));
    k.querySelectorAll('.dgrid').forEach(e => { e.setAttribute('stroke', '#d9d9de'); e.setAttribute('stroke-width', '1'); });
    k.querySelectorAll('.dnull').forEach(e => { e.setAttribute('stroke', '#555'); e.setAttribute('stroke-width', '1.5'); });
    k.querySelectorAll('.dtext').forEach(e => { e.setAttribute('fill', '#555'); e.setAttribute('font-size', '10'); e.setAttribute('font-family', 'Helvetica, Arial, sans-serif'); });
    k.querySelectorAll('.dline').forEach(e => { e.setAttribute('fill', 'none'); e.setAttribute('stroke-width', '1.6'); e.setAttribute('stroke-linejoin', 'round'); });
    k.querySelectorAll('.dcur').forEach(e => { e.setAttribute('stroke', '#555'); e.setAttribute('stroke-dasharray', '3 3'); });
    k.querySelectorAll('circle').forEach(e => e.setAttribute('stroke-width', e.getAttribute('stroke-width') || '0'));
    const zeilen = Math.ceil(namen.length / 2), kopfH = 52 + zeilen * 15 + (vgl ? 14 : 0), gesamt = kopfH + H + 4;
    k.setAttribute('x', 0); k.setAttribute('y', kopfH); k.setAttribute('width', W); k.setAttribute('height', H);
    const f = 'font-family="Helvetica, Arial, sans-serif"';
    const kopf = `<text x="8" y="18" font-size="13" font-weight="700" ${f} fill="#111">${esc(tel.name)}</text>
      <text x="8" y="33" font-size="10" ${f} fill="#555">${esc((m ? m.name + ' · ' : '') + telText(tel))}</text>
      ${namen.map((nm, i) => `<rect x="${8 + (i % 2) * 175}" y="${42 + Math.floor(i / 2) * 15}" width="10" height="10" rx="2" fill="${farbe(nm).replace('var(--text)', '#111')}"/><text x="${22 + (i % 2) * 175}" y="${51 + Math.floor(i / 2) * 15}" font-size="10" ${f} fill="#111">${esc(telName(nm))}</text>`).join('')}
      ${vgl ? `<text x="8" y="${42 + zeilen * 15 + 10}" font-size="9" ${f} fill="#555">Gestrichelt: Vergleich mit ${esc(telText(vgl))}</text>` : ''}`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W * 3}" height="${gesamt * 3}" viewBox="0 0 ${W} ${gesamt}"><rect width="${W}" height="${gesamt}" fill="#fff"/>${kopf}${new XMLSerializer().serializeToString(k)}</svg>`;
    try {
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
      const bild = new Image();
      await new Promise((ok, fehler) => { bild.onload = ok; bild.onerror = fehler; bild.src = url; });
      const c = document.createElement('canvas'); c.width = W * 3; c.height = gesamt * 3;
      c.getContext('2d').drawImage(bild, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      const png = await new Promise(ok => c.toBlob(ok, 'image/png'));
      if (!png) throw new Error('leer');
      await dateiAusgeben(`Telemetrie_${tel.name.replace(/[^\p{L}\p{N}._-]+/gu, '_')}.png`, 'image/png', png);
    } catch { await frage('Das Bild konnte nicht erstellt werden.', 'OK', false); }
  };
  zeichnen();
  return b;
}

function telemetrieHtml(m) {
  const liste = [...(m.telemetrie || [])].sort((a, b) => `${b.datum}${b.start}`.localeCompare(`${a.datum}${a.start}`));
  return `<h2>Telemetrie</h2><div class="karte">
    ${liste.length ? '' : '<p class="leise" style="margin-top:0">Lade ein Protokoll vom Sender (CSV, bei EdgeTX/OpenTX im Ordner „LOGS“), um Höhe, Steigen, Spannungen und Empfang als Liniendiagramm zu sehen.</p>'}
    ${liste.map(t => `<div class="ortzeile" style="margin:0 0 10px"><span><strong>${esc(t.name)}</strong><br><small class="leise">${esc(telText(t))}${telFlug(t.id) ? ' · 📎 Flug ' + esc(telFlug(t.id).von) + '–' + esc(telFlug(t.id).bis) : ''}<br>${esc(telKurz(t))}</small></span>
      <span style="display:flex;gap:6px"><button type="button" class="knopf" data-tz="${esc(t.id)}">Diagramm</button><button type="button" class="knopf gefahr" data-tzweg="${esc(t.id)}" aria-label="Telemetrie löschen">✕</button></span></div>`).join('')}
    <label class="knopf zweit breit dateiknopf" for="telemetrie">Telemetriedatei (CSV) laden</label></div>`;
}
async function telemetrieLaden(dateien) {
  const id = S.telemetrieModell;
  dateien = [...dateien];
  const mehrere = dateien.length > 1, gelesen = [], uebersprungen = [];
  let zugeordnet = 0, letzter = null;
  try {
    if (!modellVon(id)) throw new Error('Das Modell wurde nicht gefunden.');
    for (const datei of dateien.sort((a, b) => a.name.localeCompare(b.name))) {
      const m = modellVon(id), vorhanden = m.telemetrie || [];
      try {
        if (datei.size > 15 * 1048576) throw new Error('Die Datei ist zu groß (über 15 MB).');
        const eintrag = telemetrieEinlesen(await datei.text(), datei.name);
        if (vorhanden.some(t => t.datum === eintrag.datum && t.start === eintrag.start && t.dauer === eintrag.dauer)) throw new Error('Diese Datei ist bei diesem Modell schon geladen.');
        if (vorhanden.length >= 25) throw new Error('Pro Modell sind höchstens 25 Telemetrie-Dateien möglich. Bitte lösche zuerst alte.');
        await speichern('modelle', { ...m, telemetrie: [...vorhanden, eintrag] });
        gelesen.push(eintrag); letzter = eintrag;
        if (mehrere) {
          const flug = telPassenderFlug(modellVon(id), eintrag);
          if (flug) { await speichern('fluege', { ...flug, telemetrieId: eintrag.id }); zugeordnet++; }
        }
      } catch (e) {
        if (!mehrere) throw e;
        uebersprungen.push(`${datei.name}: ${e.message || 'nicht lesbar'}`);
      }
    }
    document.querySelectorAll('.blatt').forEach(e => e.remove());
    render();
    modellDetail(id);
    if (mehrere) {
      await frage(`${gelesen.length} von ${dateien.length} Dateien geladen, ${zugeordnet} davon einem Flug zugeordnet.${uebersprungen.length ? `\n\nNicht geladen:\n${uebersprungen.slice(0, 8).join('\n')}${uebersprungen.length > 8 ? `\n… und ${uebersprungen.length - 8} weitere` : ''}` : ''}${gelesen.length > zugeordnet ? '\n\nNicht zugeordnete Telemetrie kannst Du im Flug von Hand auswählen.' : ''}`, 'OK', false);
      return;
    }
    telemetrieAnzeigen(id, letzter.id);
    const flug = telPassenderFlug(modellVon(id), letzter);
    if (flug && await frage(`Diese Telemetrie dem Flug vom ${datumText(flug.datum)}, ${flug.von}–${flug.bis} Uhr zuordnen?`, 'Zuordnen')) {
      await speichern('fluege', { ...flug, telemetrieId: letzter.id });
      render();
    }
  } catch (e) { await frage(e.message || 'Die Datei konnte nicht gelesen werden.', 'OK', false); }
}

/* ---------- Wartung und Akkus ---------- */
function wartungStand(m, fluege) {
  const log = [...(m.wartung || [])].sort((a, b) => b.datum.localeCompare(a.datum));
  const letzte = log[0]?.datum ?? null;
  const min = summe(fluege.filter(f => !letzte || f.datum > letzte));
  const grenze = m.wartungAlle > 0 ? Math.round(m.wartungAlle * 60) : null;
  let status = null;
  if (grenze) {
    const rest = dauerText(Math.max(0, grenze - min));
    status = min >= grenze ? { k: 'rot', text: `Wartung fällig (${dauerText(min)} von ${dauerText(grenze)})` }
      : min >= grenze * 0.9 ? { k: 'gelb', text: `Wartung bald fällig, noch ${rest}` }
      : { k: 'gruen', text: `Wartung in ${rest}` };
  }
  return { log, letzte, min, grenze, status };
}
/** Zyklen = bisherige (von Hand) + Flüge, bei denen dieser Akku gewählt wurde. */
const akkuAusFluegen = a => S.fluege.reduce((n, f) => n + (f.akkus?.includes(a.id) ? 1 : 0), 0);
const akkuGesamt = a => a.zyklen + akkuAusFluegen(a);
const akkuStufe = a => a.max > 0 ? (akkuGesamt(a) >= a.max ? 'rot' : akkuGesamt(a) >= a.max * 0.9 ? 'gelb' : 'gruen') : 'grau';
/** Vorgewählte Akkus für ein Modell (je Gerät gemerkt; hat das Modell nur einen Akku, ist er vorgewählt). */
function akkuAuswahl(modellId) {
  const m = modellVon(modellId), akkus = m?.akkus || [], ids = S.config.akkuWahl?.[modellId];
  if (!akkus.length) return [];
  return ids ? akkus.filter(a => ids.includes(a.id)).map(a => a.id) : akkus.length === 1 ? [akkus[0].id] : [];
}
function akkuChips(m, wahl, klasse) {
  return (m?.akkus || []).map(a => `<label class="akkuchip"><input type="checkbox" class="${klasse}" value="${esc(a.id)}" ${wahl.includes(a.id) ? 'checked' : ''}>
    <span>${esc(a.name)} <small>${akkuGesamt(a)}${a.max ? '/' + a.max : ''}</small></span></label>`).join('');
}
function modellChips(m) {
  const chips = [];
  const st = wartungStand(m, S.fluege.filter(f => f.modellId === m.id)).status;
  if (st && st.k !== 'gruen') chips.push(`<span class="status ${st.k}">🔧 ${esc(st.text)}</span>`);
  for (const a of m.akkus || []) if (['rot', 'gelb'].includes(akkuStufe(a))) chips.push(`<span class="status ${akkuStufe(a)}">🔋 ${esc(a.name)} ${akkuGesamt(a)}/${a.max}</span>`);
  return chips.length ? `<span style="display:block">${chips.join(' ')}</span>` : '';
}
function wartungsHinweis() {
  const namen = S.modelle.filter(m => wartungStand(m, S.fluege.filter(f => f.modellId === m.id)).status?.k === 'rot' || (m.akkus || []).some(a => akkuStufe(a) === 'rot')).map(m => m.name);
  if (!namen.length) return '';
  return `<button type="button" class="hinweis rot" data-tab="modelle"><strong>🔧 Wartung fällig</strong>${esc(namen.join(', '))}. Antippen für Details.</button>`;
}
function auswertungHtml(eigene) {
  if (!eigene.length) return '';
  const min = eigene.map(flugMinuten), gesamt = min.reduce((a, b) => a + b, 0);
  const sortiert = [...eigene].sort((a, b) => a.datum.localeCompare(b.datum));
  const zeile = (k, v) => `<tr><td>${k}</td><td>${esc(v)}</td></tr>`;
  const jahre = gruppen(eigene, f => f.datum.slice(0, 4)).sort((a, b) => b.k.localeCompare(a.k));
  return `<h2>Auswertung</h2><div class="karte"><table>${zeile('Durchschnitt je Flug', dauerText(Math.round(gesamt / eigene.length)))}${zeile('Längster Flug', dauerText(Math.max(...min)))}
    ${(() => { const h = eigene.map(f => ({ f, v: flugKennzahl(f, 'Max. Höhe') })).filter(x => x.v != null).sort((a, b) => b.v - a.v)[0]; return h ? zeile('Höchster Flug', `${messwert(h.v)} m (${datumText(h.f.datum)})`) : ''; })()}
    ${zeile('Flugtage', new Set(eigene.map(f => f.datum)).size)}${zeile('Erster Flug', datumText(sortiert[0].datum))}${zeile('Letzter Flug', datumText(sortiert.at(-1).datum))}
    ${jahre.map(j => zeile(`Jahr ${j.k}`, `${j.anzahl} ${j.anzahl === 1 ? 'Flug' : 'Flüge'} · ${dauerText(j.min)}`)).join('')}</table></div>`;
}
function wartungHtml(m, eigene) {
  const st = wartungStand(m, eigene);
  return `<h2>Wartung</h2><div class="karte">
    ${st.status ? `<span class="status ${st.status.k}">🔧 ${esc(st.status.text)}</span>` : '<div class="leise">Kein Intervall eingetragen. Unter „Bearbeiten“ kannst Du „Wartung alle … Flugstunden“ setzen.</div>'}
    <p style="margin:8px 0">Flugzeit seit ${st.letzte ? `der Wartung am ${esc(datumText(st.letzte))}` : 'Beginn'}: <strong>${dauerText(st.min)}</strong></p>
    <button type="button" class="knopf breit" id="wartungNeu" style="margin-top:0">Wartung eintragen</button>
    ${st.log.slice(0, 5).map(w => `<div class="ortzeile" style="margin:8px 0 0"><span><strong>${esc(datumText(w.datum))}</strong>${w.notiz ? `<br><small class="leise">${esc(w.notiz)}</small>` : ''}</span>
      <button type="button" class="knopf gefahr" data-wweg="${esc(w.datum)}|${esc(w.notiz)}">Löschen</button></div>`).join('')}
    ${st.log.length > 5 ? `<div class="leise">und ${st.log.length - 5} ältere Einträge</div>` : ''}</div>`;
}
function akkuHtml(m) {
  const akkus = m.akkus || [];
  return `<h2>Akkus</h2><div class="karte">
    ${akkus.length ? '<p class="leise" style="margin-top:0">Wähle beim Flug den Akku, dann zählt der Zyklus automatisch. „+1/−1“ ändert nur die Zahl „bisher“, z. B. für Ladungen ohne Flug.</p>' : ''}
    ${akkus.map(a => `<div class="ortzeile" style="margin:0 0 10px"><span><strong>${esc(a.name)}</strong><br><span class="status ${akkuStufe(a)}">${akkuGesamt(a)}${a.max ? ` / ${a.max}` : ''} Zyklen</span>
        <small class="leise">${akkuAusFluegen(a)} aus Flügen${a.zyklen ? ` + ${a.zyklen} bisher` : ''}</small></span>
      <span style="display:flex;gap:6px"><button type="button" class="knopf zweit" data-akku="${esc(a.id)}" data-d="-1" aria-label="Zyklus abziehen">−1</button>
      <button type="button" class="knopf" data-akku="${esc(a.id)}" data-d="1" aria-label="Zyklus zählen">+1</button>
      <button type="button" class="knopf gefahr" data-akkuweg="${esc(a.id)}" aria-label="Akku löschen">✕</button></span></div>`).join('') || '<div class="leise">Noch kein Akku angelegt.</div>'}
    <button type="button" class="knopf zweit breit" id="akkuNeu">+ Akku hinzufügen</button></div>`;
}
function ansichtModelle() {
  if (!S.modelle.length) return '<p class="leer">Noch keine Modelle.<br>Tippe oben auf „+ Modell“.</p>';
  return KATEGORIEN.map(k => {
    const liste = S.modelle.filter(m => m.kategorie === k).sort(nachName);
    if (!liste.length) return '';
    return `<h2>${esc(k)}</h2><div class="liste">${liste.map(m => `<button type="button" class="zeile" data-modell="${esc(m.id)}">${bildHtml(m)}
      <span class="mitte"><strong>${esc(m.name)}</strong><small>${m.spannweite != null ? zahlText(m.spannweite, 'cm') : ''}${m.gewicht != null ? ` · ${zahlText(m.gewicht, 'g')}` : ''}</small>
      ${statusHtml(modellWind(m))}${modellChips(m)}</span></button>`).join('')}</div>`;
  }).join('');
}

function wetterKarte(w) {
  if (!w) return '';
  const tag = w.stunden.filter(s => w.auf && s.zeit + 3600000 > w.auf && s.zeit < w.unter);
  const zeilen = tag.map(s => ({ s, t: thermik(s) }));
  if (!zeilen.some(z => z.t)) return '';
  const beste = Math.max(...zeilen.map(z => z.t?.stufe ?? 0));
  const fenster = beste >= 1 ? zeilen.filter(z => z.t?.stufe === beste) : [];
  const zusammenfassung = beste >= 1
    ? `Beste Thermik (${['', 'mäßig', 'gut', 'stark'][beste]}): ${uhrText(new Date(fenster[0].s.zeit))}–${uhrText(new Date(fenster.at(-1).s.zeit + 3600000))} Uhr`
    : 'Heute kaum Thermik zu erwarten.';
  const jetzt = z => Date.now() >= z.s.zeit && Date.now() < z.s.zeit + 3600000;
  return `<h2>Wetter und Thermik</h2><div class="karte"><strong>${zusammenfassung}</strong>
    <table><tr><th>Uhrzeit</th><th>Temp.</th><th>Wolken</th><th>Regen</th><th>Thermik</th></tr>${zeilen.map(z => `<tr class="${jetzt(z) ? 'jetzt' : ''}">
      <td>${uhrText(new Date(z.s.zeit))}</td><td>${z.s.temp == null ? '–' : Math.round(z.s.temp) + ' °C'}</td><td>${z.s.wolken == null ? '–' : Math.round(z.s.wolken) + ' %'}</td>
      <td>${z.s.regenW == null ? '–' : Math.round(z.s.regenW) + ' %'}</td>
      <td class="${z.t?.stufe >= 2 ? 'gruen' : ''}">${z.t ? esc(z.t.text) + (z.t.gewitter ? ' ⚡' : '') : '–'}${z.t?.basis && z.t.stufe >= 1 ? `<small>Basis ca. ${z.t.basis} m</small>` : ''}</td></tr>`).join('')}</table>
    <p class="leer-klein leise">Grobe Schätzung aus Vorhersagewerten (Temperatur, Taupunkt, Wolken, Labilität). ⚡ = Gewitterneigung. Basis = geschätzte Wolkenuntergrenze über Grund. Keine Messung vor Ort.</p></div>`;
}
function platzKarte(ort) {
  const p = S.config.platz;
  const weit = ausserhalbPlatz();
  const lage = !p ? 'Noch kein Flugplatz festgelegt: Die Flugzeitregeln gelten überall.'
    : ort?.lat == null ? 'Ohne Standort gelten die Flugzeitregeln vorsichtshalber.'
    : weit == null ? `✅ Du bist am Flugplatz (${abstandText(entfernungMeter(p, ort))} vom Mittelpunkt). Die Flugzeitregeln gelten.`
    : `Du bist ${abstandText(weit)} vom Flugplatz entfernt: keine Flugzeitregeln.`;
  return `<h2>Flugplatz</h2><div class="karte">${p ? `<strong>${esc(p.name)}</strong><div class="leise">Umkreis ${p.radius} m</div>` : ''}<p style="margin:6px 0 10px">${esc(lage)}</p>
    <div class="knopfreihe"><button type="button" class="knopf" data-akt="platzkarte">Auf der Karte festlegen</button>${ort ? `<button type="button" class="knopf zweit" data-akt="platzsetzen">${p ? 'Hierher verlegen' : 'Hier ist unser Flugplatz'}</button>` : ''}
    ${p ? '<button type="button" class="knopf zweit" data-akt="platzradius">Umkreis ändern</button><button type="button" class="knopf gefahr" data-akt="platzweg">Entfernen</button>' : ''}</div>
    <p class="leise" style="margin:8px 0 0">Die Flugzeitregeln (Flugverbot und Sonnenzeiten) gelten nur innerhalb des Umkreises. Der Flugplatz wird auf jedem Gerät einzeln festgelegt.</p></div>`;
}
async function platzSetzen() {
  const ort = S.config.ort;
  if (ort?.lat == null) return;
  if (!await frage(`„${ort.name}“ als Flugplatz festlegen?\n\nNur dort gelten die Flugzeitregeln.`, 'Festlegen')) return;
  await configSpeichern({ platz: { name: ort.name, lat: ort.lat, lon: ort.lon, radius: S.config.platz?.radius ?? 1500 } });
  render();
}
function platzRadius() {
  const b = blatt('Umkreis des Flugplatzes', `<label>Umkreis in Metern<input name="radius" inputmode="numeric" value="${S.config.platz.radius}"></label>
    <p class="leise">Innerhalb dieses Abstands zum gemerkten Mittelpunkt gelten die Flugzeitregeln. Für ein Dorf eher 1500–3000 m, für einen genau eingemessenen Platz 300–800 m.</p>`, async () => {
    const r = zahlLesen(b.q('[name=radius]').value);
    if (r == null || Number.isNaN(r) || r < 50 || r > 50000) return formFehler(b, 'Bitte einen Wert zwischen 50 und 50000 Metern eingeben.');
    await configSpeichern({ platz: { ...S.config.platz, radius: Math.round(r) } });
  });
}
/* ---------- Import aus einer Flugbuch-Datei (.FBD, XML) ---------- */
const FBD_TYP = { 0: 'Motorflugzeug', 1: 'Segler', 2: 'Hubschrauber', 3: 'Drohne', 6: 'Gleitschirm' };
const FBD_GEWICHT = { 0: 'bis 250 g', 1: 'bis 2 kg', 2: 'bis 12 kg', 3: 'bis 25 kg', 4: 'bis 150 kg' };
const nameSchluessel = t => t.toLowerCase().split(/[\s,.;-]+/).filter(Boolean).sort().join(' ');
const modellSchluessel = t => t.toLowerCase().replace(/[\s._-]+/g, '');
const pilotName = t => { const [nach, vor] = t.split(',').map(x => x.trim()); return vor ? `${vor} ${nach}` : t.trim(); };

function fbdLesen(text) {
  const xml = new DOMParser().parseFromString(text.replace(/^﻿/, ''), 'application/xml');
  if (xml.querySelector('parsererror') || xml.documentElement.nodeName !== 'Flugbuch') throw new Error('Das ist keine Flugbuch-Datei (.FBD).');
  const wert = (e, t) => (e.querySelector(t)?.textContent || '').trim();
  const zeit = t => { const m = t.match(/^(\d{2})\.(\d{2})\.(\d{2,4}) (\d{2}):(\d{2})/); return m ? { datum: `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2]}-${m[1]}`, uhr: `${m[4]}:${m[5]}` } : null; };
  const eintraege = [];
  for (const e of xml.querySelectorAll('Flugbuch > Eintrag')) {
    if (wert(e, 'istGueltig') === 'Falsch') continue;
    const a = zeit(wert(e, 'Start')), z = zeit(wert(e, 'Ende'));
    if (!a || !z || a.datum !== z.datum || z.uhr < a.uhr || !wert(e, 'Modellbezeichnung') || !wert(e, 'PilotenName')) continue;
    eintraege.push({ pilot: wert(e, 'PilotenName'), modell: wert(e, 'Modellbezeichnung'), typ: Number(wert(e, 'ModellTypCodes')), klasse: Number(wert(e, 'Gewichtsklassen')),
      datum: a.datum, von: a.uhr, bis: z.uhr, ort: wert(e, 'Aufstiegsort'), notiz: wert(e, 'Notizen') });
  }
  if (!eintraege.length) throw new Error('Die Datei enthält keine gültigen Flüge.');
  return eintraege;
}

async function fbdImport(datei) {
  try {
    if (datei.size > 20 * 1048576) throw new Error('Die Datei ist zu groß.');
    const liste = fbdLesen(await datei.text());
    // Piloten und Modelle zuordnen
    const pilotenDatei = [...new Set(liste.map(x => x.pilot))];
    const pilotZu = new Map(), neuePiloten = [];
    for (const n of pilotenDatei) {
      const k = nameSchluessel(n);
      const treffer = S.pilots.find(p => nameSchluessel(p.name) === k) || S.pilots.find(p => { const a = new Set(nameSchluessel(p.name).split(' ')), b = k.split(' '); return b.every(t => a.has(t)) || [...a].every(t => b.includes(t)); });
      if (treffer) pilotZu.set(n, treffer); else { const neu = { id: neueId(), name: pilotName(n).slice(0, 60) }; neuePiloten.push(neu); pilotZu.set(n, neu); }
    }
    const modellZu = new Map(), neueModelle = [];
    for (const x of liste) {
      const k = modellSchluessel(x.modell);
      if (modellZu.has(k)) continue;
      const treffer = S.modelle.find(m => modellSchluessel(m.name) === k);
      if (treffer) modellZu.set(k, treffer);
      else { const neu = { id: neueId(), name: x.modell.slice(0, 60), kategorie: FBD_TYP[x.typ] || 'Motorflugzeug', bild: '', notiz: FBD_GEWICHT[x.klasse] ? `Gewichtsklasse: ${FBD_GEWICHT[x.klasse]}` : '' }; neueModelle.push(neu); modellZu.set(k, neu); }
    }
    // Schon vorhandene Flüge (gleiches Modell, Tag, Von, Bis) überspringen
    const schluessel = f => `${modellSchluessel(modellVon(f.modellId)?.name ?? '')}|${f.datum}|${f.von}|${f.bis}`;
    const vorhanden = new Set(S.fluege.map(schluessel));
    const neueFluege = [];
    for (const x of liste) {
      const m = modellZu.get(modellSchluessel(x.modell)), key = `${modellSchluessel(m.name)}|${x.datum}|${x.von}|${x.bis}`;
      if (vorhanden.has(key)) continue;
      vorhanden.add(key); neueFluege.push({ x, m });
    }
    const uebersprungen = liste.length - neueFluege.length;
    const daten = liste.map(x => x.datum).sort();
    const orte = [...new Set(liste.map(x => x.ort).filter(Boolean))];
    const info = `Flugbuch-Datei: ${liste.length} Flüge (${datumText(daten[0])} – ${datumText(daten.at(-1))}).\n\n`
      + `Pilot: ${pilotenDatei.map(n => `${pilotZu.get(n).name} (${neuePiloten.includes(pilotZu.get(n)) ? 'wird neu angelegt' : 'vorhanden'})`).join(', ')}\n`
      + `Modelle: ${[...new Map([...modellZu]).values()].map(m => `${m.name} (${neueModelle.includes(m) ? 'neu: ' + m.kategorie : 'vorhanden'})`).join(', ')}\n\n`
      + `Neu importiert: ${neueFluege.length}\nSchon vorhanden, übersprungen: ${uebersprungen}`;
    if (!neueFluege.length) { await frage(info + '\n\nEs gibt nichts Neues zu importieren.', 'OK', false); return; }
    if (!await frage(info, 'Importieren')) return;
    // Aufstiegsort: auf den eigenen Flugplatz abbilden (dann gelten die Regeln dort richtig)?
    const platz = S.config.platz;
    const mitPlatz = !!platz && orte.length === 1 && await frage(`Aufstiegsort in der Datei: „${orte[0]}“.\n\nDem eigenen Flugplatz „${platz.name}“ zuordnen? Dann zählen die Flüge als dort geflogen (Flugzeitregeln, Standort in der Auswertung).\n\n„Abbrechen“ importiert die Flüge trotzdem, nur ohne diese Zuordnung.`, 'Ja, zuordnen');
    for (const p of neuePiloten) await speichern('pilots', p);
    for (const m of neueModelle) await speichern('modelle', m);
    for (const { x, m } of neueFluege) {
      await speichern('fluege', { id: neueId(), pilotId: pilotZu.get(x.pilot).id, modellId: m.id, datum: x.datum, von: x.von, bis: x.bis, notiz: x.notiz.slice(0, 500), wind: null,
        ort: mitPlatz ? { name: platz.name, lat: platz.lat, lon: platz.lon } : x.ort ? { name: x.ort.slice(0, 100), lat: null, lon: null } : null });
    }
    S.jahr = 'alle'; S.suche = '';
    render();
    await frage(`${neueFluege.length} Flüge importiert${uebersprungen ? `, ${uebersprungen} ${uebersprungen === 1 ? 'war' : 'waren'} schon vorhanden` : ''}.`, 'OK', false);
  } catch (e) { await frage(e.message || 'Die Datei konnte nicht gelesen werden.', 'OK', false); }
}

/* ---------- Flugplatz auf der Karte festlegen ---------- */
const KACHEL = (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
const kachelX = (lon, z) => (lon + 180) / 360 * 256 * 2 ** z;
const kachelY = (lat, z) => (1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * 256 * 2 ** z;
const lonVonX = (x, z) => x / (256 * 2 ** z) * 360 - 180;
const latVonY = (y, z) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / (256 * 2 ** z)))) * 180 / Math.PI;

function platzAufKarte() {
  const alt = S.config.platz, ort = S.config.ort;
  let mitteLat = alt?.lat ?? ort?.lat ?? 52.45, mitteLon = alt?.lon ?? ort?.lon ?? 10.9, z = alt || ort?.lat != null ? 15 : 11;
  let pLat = alt?.lat ?? null, pLon = alt?.lon ?? null, radius = alt?.radius ?? 1500;
  const b = blatt('Flugplatz auf der Karte', `<label>Name<input name="pname" value="${esc(alt?.name ?? ort?.name ?? 'Flugplatz')}" autocomplete="off"></label>
    <div class="kartenfeld" id="kMap"><div id="kKacheln"></div><div id="kKreis" hidden></div><div id="kPunkt" hidden></div>
      <div class="kartenknoepfe"><button type="button" class="knopf zweit" id="kPlus" aria-label="Hineinzoomen">+</button><button type="button" class="knopf zweit" id="kMinus" aria-label="Herauszoomen">−</button>${ort?.lat != null ? '<button type="button" class="knopf zweit" id="kIch" aria-label="Zu meinem Standort">◎</button>' : ''}</div>
      <div class="kartenquelle">© OpenStreetMap-Mitwirkende</div></div>
    <p class="leise" id="kInfo" style="margin:6px 0">Auf die Karte tippen, um den Mittelpunkt zu setzen. Verschieben mit einem Finger, zoomen mit zwei Fingern oder + / −.</p>
    <label>Umkreis in Metern<input name="pradius" inputmode="numeric" value="${radius}"></label>`, async () => {
    const r = zahlLesen(b.q('[name=pradius]').value), name = b.q('[name=pname]').value.trim();
    if (pLat == null) return formFehler(b, 'Bitte zuerst auf der Karte den Mittelpunkt antippen.');
    if (!name) return formFehler(b, 'Bitte einen Namen eingeben.');
    if (r == null || Number.isNaN(r) || r < 50 || r > 50000) return formFehler(b, 'Bitte einen Umkreis zwischen 50 und 50000 Metern eingeben.');
    await configSpeichern({ platz: { name: name.slice(0, 80), lat: Math.round(pLat * 1e6) / 1e6, lon: Math.round(pLon * 1e6) / 1e6, radius: Math.round(r) } });
  }, 'Übernehmen');
  const feld = b.q('#kMap'), kacheln = b.q('#kKacheln'), kreis = b.q('#kKreis'), punkt = b.q('#kPunkt');
  const bilder = new Map();
  const groesse = () => ({ w: feld.clientWidth || 320, h: feld.clientHeight || 320 });
  function zeichnen() {
    const { w, h } = groesse(), cx = kachelX(mitteLon, z), cy = kachelY(mitteLat, z), n = 2 ** z;
    const x0 = cx - w / 2, y0 = cy - h / 2, noetig = new Set();
    for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y0 + h) / 256); ty++) for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x0 + w) / 256); tx++) {
      if (ty < 0 || ty >= n) continue;
      const id = `${z}/${tx}/${ty}`; noetig.add(id);
      let img = bilder.get(id);
      if (!img) {
        img = new Image(); img.className = 'kachel'; img.alt = ''; img.draggable = false; img.decoding = 'async';
        img.src = KACHEL(z, ((tx % n) + n) % n, ty); kacheln.append(img); bilder.set(id, img);
      }
      img.style.transform = `translate(${Math.round(tx * 256 - x0)}px,${Math.round(ty * 256 - y0)}px)`;
    }
    for (const [id, img] of bilder) if (!noetig.has(id)) { img.remove(); bilder.delete(id); }
    if (pLat != null) {
      const px = kachelX(pLon, z) - x0, py = kachelY(pLat, z) - y0, r = radius / (156543.03392 * Math.cos(pLat * Math.PI / 180) / 2 ** z);
      punkt.hidden = kreis.hidden = false;
      punkt.style.transform = `translate(${px}px,${py}px)`;
      kreis.style.width = kreis.style.height = `${2 * r}px`; kreis.style.transform = `translate(${px - r}px,${py - r}px)`;
    }
  }
  const zoomZu = (neu, ax, ay) => {      // Bildpunkt (ax, ay) bleibt an seiner Stelle
    neu = Math.max(3, Math.min(18, neu)); if (neu === z) return;
    const { w, h } = groesse(), x0 = kachelX(mitteLon, z) - w / 2, y0 = kachelY(mitteLat, z) - h / 2;
    const lat = latVonY(y0 + ay, z), lon = lonVonX(x0 + ax, z); z = neu;
    mitteLon = lon - (ax - w / 2) / 256 / 2 ** z * 360;
    const ym = kachelY(lat, z) - (ay - h / 2); mitteLat = latVonY(ym, z);
    zeichnen();
  };
  const imFeld = e => { const r = feld.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const punktSetzen = (px, py) => {
    const { w, h } = groesse(), x0 = kachelX(mitteLon, z) - w / 2, y0 = kachelY(mitteLat, z) - h / 2;
    pLat = latVonY(y0 + py, z); pLon = lonVonX(x0 + px, z);
    b.q('#kInfo').textContent = `Mittelpunkt: ${pLat.toFixed(5).replace('.', ',')} / ${pLon.toFixed(5).replace('.', ',')}`;
    zeichnen();
  };
  const zeiger = new Map(); let weg = 0, pinchD = null, gezogen = false;
  const schwelle = e => e.pointerType === 'mouse' ? 12 : 6;     // Maus/Trackpad wackelt beim Klicken leicht
  feld.addEventListener('pointerdown', e => {
    if (e.target.closest('.kartenknoepfe')) return;
    gezogen = false;
    feld.setPointerCapture?.(e.pointerId); zeiger.set(e.pointerId, { ...imFeld(e) }); weg = 0;
    if (zeiger.size === 2) { const [p, q] = [...zeiger.values()]; pinchD = Math.hypot(p.x - q.x, p.y - q.y) || 1; }
  });
  feld.addEventListener('pointermove', e => {
    const p = zeiger.get(e.pointerId); if (!p) return;
    const neu = imFeld(e), dx = neu.x - p.x, dy = neu.y - p.y; p.x = neu.x; p.y = neu.y;
    if (zeiger.size === 2) {
      const [a, c] = [...zeiger.values()], d = Math.hypot(a.x - c.x, a.y - c.y) || 1; weg = 99;
      if (d / pinchD > 1.6) { zoomZu(z + 1, (a.x + c.x) / 2, (a.y + c.y) / 2); pinchD = d; }
      else if (d / pinchD < 0.62) { zoomZu(z - 1, (a.x + c.x) / 2, (a.y + c.y) / 2); pinchD = d; }
      return;
    }
    weg += Math.abs(dx) + Math.abs(dy);
    if (weg < schwelle(e)) return;
    mitteLon = lonVonX(kachelX(mitteLon, z) - dx, z); mitteLat = latVonY(Math.max(0, Math.min(256 * 2 ** z, kachelY(mitteLat, z) - dy)), z);
    zeichnen();
  });
  const ende = e => {
    const p = zeiger.get(e.pointerId); if (!p) return;
    gezogen = weg >= schwelle(e);
    if (!gezogen && zeiger.size === 1) punktSetzen(p.x, p.y);
    zeiger.delete(e.pointerId); pinchD = null;
  };
  // Zusätzlich über den normalen Klick (falls ein Browser die Zeigerereignisse anders meldet)
  feld.addEventListener('click', e => {
    if (e.target.closest('.kartenknoepfe') || gezogen) { gezogen = false; return; }
    const { x, y } = imFeld(e); punktSetzen(x, y);
  });
  feld.addEventListener('pointerup', ende); feld.addEventListener('pointercancel', ende);
  let radZeit = 0;
  feld.addEventListener('wheel', e => {
    e.preventDefault(); if (Date.now() - radZeit < 250) return; radZeit = Date.now();
    const { x, y } = imFeld(e); zoomZu(z + (e.deltaY < 0 ? 1 : -1), x, y);
  }, { passive: false });
  b.q('#kPlus').onclick = () => { const { w, h } = groesse(); zoomZu(z + 1, w / 2, h / 2); };
  b.q('#kMinus').onclick = () => { const { w, h } = groesse(); zoomZu(z - 1, w / 2, h / 2); };
  const ich = b.el.querySelector('#kIch');
  if (ich) ich.onclick = () => { mitteLat = ort.lat; mitteLon = ort.lon; z = Math.max(z, 15); zeichnen(); };
  b.q('[name=pradius]').addEventListener('input', () => { const r = zahlLesen(b.q('[name=pradius]').value); if (r > 0 && r <= 50000) { radius = r; zeichnen(); } });
  zeichnen();
  requestAnimationFrame(zeichnen);
  return b;
}
async function platzEntfernen() {
  if (!await frage('Flugplatz entfernen? Danach gelten die Flugzeitregeln wieder überall.', 'Entfernen')) return;
  const { platz, ...rest } = S.config;
  await transaktion(['config'], t => t.objectStore('config').put(rest));
  S.config = rest;
  render();
}
function ansichtWind() {
  const ort = S.config.ort;
  const gpsInfo = ort?.zeit ? `<div class="leise">GPS ${ort.lat.toFixed(5)}, ${ort.lon.toFixed(5)} · Genauigkeit ±${esc(ort.genauigkeit)} m<br>Bestimmt am ${esc(datumText(tagText(new Date(ort.zeit))))} um ${uhrText(new Date(ort.zeit))} Uhr</div>` : '';
  const ortKarte = `<h2>Standort</h2><div class="karte"><strong>${ort ? esc(ort.name) : 'Noch kein Standort bestimmt'}</strong>${gpsInfo}
    ${ort ? `<div><a href="https://www.openstreetmap.org/?mlat=${Number(ort.lat)}&amp;mlon=${Number(ort.lon)}#map=15/${Number(ort.lat)}/${Number(ort.lon)}" target="_blank" rel="noopener">Auf der Karte zeigen</a></div>` : ''}
    <div class="knopfreihe" style="margin-top:10px"><button type="button" class="knopf zweit" data-akt="gps">Standort bestimmen</button>
    <button type="button" class="knopf zweit" data-akt="ortsuche">Ort suchen</button>
    ${ort ? '<button type="button" class="knopf zweit" data-akt="ortname">Namen ändern</button>' : ''}</div></div>${platzKarte(ort)}`;
  if (!ort) return `${regelHeute()}<p class="leer">Bestimme Deinen Standort, damit die Winddaten geladen werden.</p>${ortKarte}`;
  const w = windHeute();
  let html = regelHeute() + (S.windFehler ? `<div class="fehler">${esc(S.windFehler)}</div>` : '');
  if (!w) {
    html += `<p class="leer">${S.windLaedt ? 'Winddaten werden geladen …' : 'Keine aktuellen Winddaten.'}</p>`;
  } else {
    const j = w.jetzt;
    html += `<div class="karte"><div class="windgross"><div><small class="leise">Wind km/h</small><b>${kmh(j.mittel)}</b></div>
      <div><small class="leise">Böen km/h</small><b>${kmh(j.boe)}</b></div>
      <div><small class="leise">aus</small><b>${richtungText(j.richtung)}${j.richtung != null ? ` <span class="pfeil" style="transform:rotate(${(Number(j.richtung) + 180) % 360}deg)">↑</span>` : ''}</b></div></div>
      <p class="leise" style="margin:6px 0 0;text-align:center">Stand ${uhrText(new Date(w.geladen))} Uhr · Messhöhe 10 m · Vorhersagemodell, keine Messung vor Ort</p></div>`;
  }
  html += wetterKarte(w);
  html += `<button type="button" class="knopf breit" data-akt="windneu" ${S.windLaedt ? 'disabled' : ''}>${S.windLaedt ? 'Lädt …' : 'Wind aktualisieren'}</button>`;
  if (w && S.modelle.length) {
    const rang = { rot: 0, gruen: 1, grau: 2 };
    const liste = S.modelle.map(m => ({ m, s: modellWind(m) })).sort((a, b) => rang[a.s.status] - rang[b.s.status] || nachName(a.m, b.m));
    html += `<h2>Meine Modelle jetzt</h2><div class="liste">${liste.map(({ m, s }) => `<button type="button" class="zeile" data-modell="${esc(m.id)}">${bildHtml(m)}
      <span class="mitte"><strong>${esc(m.name)}</strong>${statusHtml(s)}</span></button>`).join('')}</div>`;
  }
  if (w) {
    const gewaehlt = modellVon(S.windModell);
    html += `<h2>Tagesverlauf</h2><div class="karte"><label>Limit prüfen für<select id="windModell"><option value="">– kein Modell –</option>
      ${[...S.modelle].filter(m => m.maxWind != null).sort(nachName).map(m => `<option value="${esc(m.id)}" ${m.id === S.windModell ? 'selected' : ''}>${esc(m.name)} (max. ${zahlText(m.maxWind)} km/h)</option>`).join('')}</select></label>
      <table><tr><th>Uhrzeit</th><th>Wind</th><th>Böen</th><th>aus</th></tr>${w.stunden.map(s => {
        const limit = gewaehlt?.maxWind;
        const nacht = w.unter && (s.zeit + 3600000 <= w.auf || s.zeit > w.unter);
        const jetzt = Date.now() >= s.zeit && Date.now() < s.zeit + 3600000;
        return `<tr class="${nacht ? 'nacht' : ''} ${jetzt ? 'jetzt' : ''}"><td>${uhrText(new Date(s.zeit))}</td>
          <td class="${limit != null && s.mittel > limit ? 'rot' : ''}">${kmh(s.mittel)}</td>
          <td>${kmh(s.boe)}</td><td>${richtungText(s.richtung)}</td></tr>`;
      }).join('')}</table><p class="leise">Blasse Zeilen: vor Sonnenaufgang bzw. nach Sonnenuntergang. Werte in km/h.</p></div>`;
  }
  return html + ortKarte;
}

function gefiltert() {
  const heute = heuteText();
  const vor6 = new Date(); vor6.setDate(vor6.getDate() - 6);
  const passt = {
    heute: f => f.datum === heute,
    woche: f => f.datum >= tagText(vor6) && f.datum <= heute,
    monat: f => f.datum.startsWith(heute.slice(0, 7)),
    jahr: f => f.datum.startsWith(heute.slice(0, 4)),
    alle: () => true
  }[S.zeitraum];
  return S.fluege.filter(f => passt(f) && (!S.uPilot || f.pilotId === S.uPilot));
}

function gruppen(fluege, schluessel) {
  const karte = new Map();
  for (const f of fluege) {
    const k = schluessel(f);
    if (!karte.has(k)) karte.set(k, []);
    karte.get(k).push(f);
  }
  return [...karte].map(([k, liste]) => ({ k, anzahl: liste.length, min: summe(liste) }));
}

function gruppenHtml(titel, eintraege, name, bild) {
  const max = Math.max(1, ...eintraege.map(e => e.min));
  return `<h2>${titel}</h2><div class="liste">${eintraege.map(e => `<div class="zeile">${bild ? bild(e.k) : ''}
    <span class="mitte"><strong>${esc(name(e.k))}</strong><div class="balken" style="width:${Math.max(2, Math.round(e.min / max * 100))}%"></div></span>
    <span class="rechts">${dauerText(e.min)}<small>${e.anzahl} ${e.anzahl === 1 ? 'Flug' : 'Flüge'}</small></span></div>`).join('')}</div>`;
}

/** Pilot x Jahr: Flüge und Flugzeit, über alle Flüge (unabhängig vom gewählten Zeitraum). */
function pilotJahreTabelle() {
  const jahre = [...new Set(S.fluege.map(f => f.datum.slice(0, 4)))].sort();
  const ids = [...new Set(S.fluege.map(f => f.pilotId))];
  const zeilen = ids.map(id => ({ name: pilotVon(id)?.name ?? 'Unbekannt', fl: S.fluege.filter(f => f.pilotId === id) })).sort((a, b) => a.name.localeCompare(b.name, 'de'));
  const zelle = fl => fl.length ? `${fl.length} · ${dauerText(summe(fl))}` : '–';
  if (!zeilen.length) return '<p class="leer">Noch keine Flüge.</p>';
  return `<table class="pjahre"><thead><tr><th>Pilot</th>${jahre.map(j => `<th>${esc(j)}</th>`).join('')}<th>Gesamt</th></tr></thead><tbody>
    ${zeilen.map(z => `<tr><td>${esc(z.name)}</td>${jahre.map(j => `<td>${zelle(z.fl.filter(f => f.datum.startsWith(j)))}</td>`).join('')}<td><strong>${zelle(z.fl)}</strong></td></tr>`).join('')}
    <tr><td><strong>Alle</strong></td>${jahre.map(j => `<td><strong>${zelle(S.fluege.filter(f => f.datum.startsWith(j)))}</strong></td>`).join('')}<td><strong>${zelle(S.fluege)}</strong></td></tr></tbody></table>
    <p class="leise">Angezeigt: Anzahl Flüge · Flugzeit</p>`;
}
function pilotJahre() {
  const b = blatt('Piloten je Jahr', `<div style="overflow-x:auto">${pilotJahreTabelle()}</div>${S.fluege.length ? '<button type="button" class="knopf breit" id="pjDruck">Drucken / als PDF</button>' : ''}`);
  b.q('#pjDruck')?.addEventListener('click', () => {
    $('#druck').innerHTML = `<h1>Piloten je Jahr</h1><p>Stand ${esc(datumText(heuteText()))}</p>${pilotJahreTabelle()}`;
    window.print();
  });
}

function ansichtUebersicht() {
  const namen = { heute: 'Heute', woche: '7 Tage', monat: 'Monat', jahr: 'Jahr', alle: 'Gesamt' };
  const liste = gefiltert();
  let html = `<div class="segmente">${Object.entries(namen).map(([k, v]) => `<button type="button" data-zeitraum="${k}" class="${S.zeitraum === k ? 'aktiv' : ''}">${v}</button>`).join('')}</div>
    <label>Pilot<select id="uPilot"><option value="">Alle Piloten</option>${[...S.pilots].sort(nachName).map(p => `<option value="${esc(p.id)}" ${p.id === S.uPilot ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
    <div class="kacheln"><div><small class="leise">Flüge</small><b>${liste.length}</b></div>
    <div><small class="leise">Flugzeit</small><b>${dauerText(summe(liste))}</b></div>
    <div><small class="leise">Flugtage</small><b>${new Set(liste.map(f => f.datum)).size}</b></div>
    <div><small class="leise">mit Windwarnung</small><b>${liste.filter(f => warnt(bewerte(f.wind, f.wind?.limit))).length}</b></div></div>`;
  if (!liste.length) return html + '<p class="leer">Keine Flüge in diesem Zeitraum.</p><button type="button" class="knopf zweit breit" data-akt="pjahre">Piloten je Jahr (Übersicht, Drucken)</button>';
  const nachZeit = (a, b) => b.min - a.min;
  html += gruppenHtml('Je Pilot', gruppen(liste, f => f.pilotId).sort(nachZeit), k => pilotVon(k)?.name ?? 'Unbekannt');
  html += gruppenHtml('Je Modell', gruppen(liste, f => f.modellId).sort(nachZeit), k => modellVon(k)?.name ?? 'Unbekannt', k => bildHtml(modellVon(k)));
  html += gruppenHtml('Je Kategorie', gruppen(liste, f => modellVon(f.modellId)?.kategorie ?? 'Unbekannt').sort(nachZeit), k => k);
  if (liste.some(f => f.ort?.name)) html += gruppenHtml('Je Standort', gruppen(liste, f => f.ort?.name || 'Ohne Standort').sort(nachZeit), k => k);
  if (liste.some(f => f.stichworte?.length)) html += gruppenHtml('Je Stichwort', gruppen(liste.flatMap(f => (f.stichworte || []).map(sw => ({ ...f, sw }))), f => f.sw).sort(nachZeit), k => k);
  const lang = S.zeitraum === 'jahr' || S.zeitraum === 'alle';
  html += gruppenHtml(lang ? 'Je Monat' : 'Je Tag',
    gruppen(liste, f => f.datum.slice(0, lang ? 7 : 10)).sort((a, b) => b.k.localeCompare(a.k)),
    k => lang ? new Date(k + '-15T12:00:00').toLocaleDateString('de-DE', { month: 'long', year: 'numeric' }) : datumText(k));
  return html + '<button type="button" class="knopf breit" data-akt="csv">Diese Flüge als Tabelle (CSV) exportieren</button><button type="button" class="knopf zweit breit" data-akt="pjahre">Piloten je Jahr (Übersicht, Drucken)</button><button type="button" class="knopf zweit breit" data-akt="drucken">Flugliste drucken / als PDF</button>';
}

function ansichtMehr() {
  const installiert = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  return `<h2>Piloten</h2><div class="liste">${[...S.pilots].sort(nachName).map(p => {
      const eigene = S.fluege.filter(f => f.pilotId === p.id);
      return `<button type="button" class="zeile" data-pilot="${esc(p.id)}"><span class="mitte"><strong>${esc(p.name)}</strong></span><span class="rechts">${dauerText(summe(eigene))}<small>${eigene.length} ${eigene.length === 1 ? 'Flug' : 'Flüge'}</small></span></button>`;
    }).join('')}<button type="button" class="zeile" data-akt="neuerpilot" style="color:var(--akzent)">+ Pilot hinzufügen</button></div>
    <h2>Flugzeiten im Jahr</h2><div class="liste">${ZEITRAEUME.map(z => `<div class="zeile"><span class="mitte"><strong>${z.zeit}${z === zeitraumVon(heuteText()) ? ' <span class="status grau">jetzt</span>' : ''}</strong><small>${REGELTEXT[z.art]}</small></span></div>`).join('')}</div>
    ${dropboxKarte()}
    <h2>Datensicherung</h2><div class="karte"><p style="margin-top:0">Deine Daten liegen nur auf diesem Gerät. Sichere sie regelmäßig als Datei, z. B. in die App „Dateien“ oder iCloud Drive.</p>
    <p class="leise">Letzte Sicherung: ${S.config.letzteSicherung ? esc(datumText(S.config.letzteSicherung)) : 'noch nie'}</p>
    <button type="button" class="knopf breit" data-akt="sichern">Sicherung exportieren</button>
    <label class="knopf breit dateiknopf" for="mischen">Zusammenführen</label>
    <p class="leise">Ergänzt die Daten aus einer Sicherungsdatei, z. B. vom anderen Gerät. Neues kommt dazu, die neuere Änderung gilt.</p>
    <label class="knopf breit dateiknopf" for="fbd">Flugbuch-Datei (.FBD) importieren</label>
    <p class="leise">Liest Flüge aus einer Flugbuch-Datei ein. Piloten und Modelle werden zugeordnet oder neu angelegt, schon vorhandene Flüge übersprungen.</p>
    <label class="knopf gefahr breit dateiknopf" for="einlesen">Alles ersetzen</label>
    <p class="leise" style="margin-bottom:0">Löscht die Daten auf diesem Gerät und übernimmt nur die Datei.</p></div>
    ${installiert ? '' : `<div class="hinweis gelb"><strong>Als App installieren</strong>In Safari auf „Teilen“ und dann „Zum Home-Bildschirm“ tippen. Trage Deine Daten erst in der installierten App ein, denn sie hat einen eigenen Speicher.</div>`}
    <h2>Info</h2><div class="karte leise">FlugDatenErfassung 2.9<br>Wetterdaten: Open-Meteo.com (CC BY 4.0)<br>Ortsnamen: BigDataCloud<br>Die Windhinweise beruhen auf Vorhersagewerten. Ob geflogen wird, entscheidet der Pilot vor Ort.</div>`;
}

function render() {
  $('#titel').textContent = TITEL[S.tab];
  const knopf = $('#kopfKnopf');
  const aktion = { fluege: ['+ Flug', 'neuerflug'], modelle: ['+ Modell', 'neuesmodell'] }[S.tab];
  knopf.hidden = !aktion;
  if (aktion) { knopf.textContent = aktion[0]; knopf.className = 'knopf'; knopf.dataset.akt = aktion[1]; }
  const ansicht = { fluege: ansichtFluege, modelle: ansichtModelle, wind: ansichtWind, uebersicht: ansichtUebersicht, mehr: ansichtMehr }[S.tab];
  const sucheAktiv = document.activeElement?.id === 'suche' ? document.activeElement.selectionStart : null;
  const regel = S.tab === 'fluege' || (S.tab === 'modelle' && zeitraumVon(heuteText()).art === 'verbot') ? regelHeute() : '';
  $('#inhalt').innerHTML = regel + (S.tab === 'fluege' ? wartungsHinweis() + sicherungsHinweis() : '') + (S.tab === 'fluege' || S.tab === 'modelle' ? windBanner() : '') + ansicht();
  document.documentElement.style.setProperty('--kopf', $('header').offsetHeight + 'px');
  if (sucheAktiv !== null && $('#suche')) { $('#suche').focus(); $('#suche').setSelectionRange(sucheAktiv, sucheAktiv); }
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('aktiv', b.dataset.tab === S.tab));
  const zahl = S.modelle.filter(m => warnt(modellWind(m).status)).length;
  $('#windZahl').hidden = !zahl;
  $('#windZahl').textContent = zahl;
}

/* ---------- Formulare ---------- */
function flugFormular(id, vorgabe) {
  const alt = S.fluege.find(f => f.id === id);
  if (!alt && !S.modelle.length) {
    frage('Bitte lege zuerst ein Modell an.', 'Modell anlegen').then(ja => { if (ja) modellFormular(); });
    return;
  }
  const jetzt = new Date();
  const f = alt || { datum: heuteText(), von: uhrText(jetzt), bis: '', pilotId: aktiverPilot() || S.config.letzterPilot, modellId: aktivesModell()?.id, notiz: '', ort: ortKurz(S.config.ort), ...vorgabe };
  const pilotDa = pilotVon(f.pilotId) ? f.pilotId : (S.pilots[0]?.id ?? 'neu');
  const b = blatt(alt ? 'Flug bearbeiten' : 'Neuer Flug', `
    <label>Pilot (wer fliegt)<select name="pilot">${[...S.pilots].sort(nachName).map(p => `<option value="${esc(p.id)}" ${p.id === pilotDa ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}<option value="neu" ${pilotDa === 'neu' ? 'selected' : ''}>+ Neuer Pilot …</option></select></label>
    <label id="neuName">Name des neuen Piloten<input name="pilotName" autocomplete="off"></label>
    <label>Flugzeug<select name="modell">${[...S.modelle].sort(nachName).map(m => `<option value="${esc(m.id)}" ${m.id === f.modellId ? 'selected' : ''}>${esc(m.name)} (${esc(m.kategorie)})</option>`).join('')}</select></label>
    <div id="akkuFeld"></div>
    <div id="telFeld"></div>
    <label>Tag<input type="date" name="datum" value="${esc(f.datum)}"></label>
    <div class="paar">${['von', 'bis'].map(n => `<div class="zeitfeld"><label>${n === 'von' ? 'Von' : 'Bis'}<input type="text" name="${n}" value="${esc(f[n])}" inputmode="numeric" maxlength="5" placeholder="z. B. 1630" autocomplete="off"></label>
    <button type="button" class="knopf zweit" data-jetzt="${n}">Jetzt</button></div>`).join('')}</div>
    <p class="leise" style="margin-top:0">Uhrzeit einfach als Zahl eingeben: 16 = 16:00, 1630 = 16:30</p>
    <div class="karte">Flugdauer: <strong id="dauer">–</strong></div>
    <div id="flugRegel"></div>
    <label>Standort<input name="ort" value="${esc(f.ort?.name)}" autocomplete="off"></label>
    <div id="flugWind"></div>
    <div style="margin:8px 0 4px" class="leise">Stichworte</div>
    <div>${STICHWORTE.map(sw => `<label class="akkuchip"><input type="checkbox" class="stichbox" value="${esc(sw)}" ${f.stichworte?.includes(sw) ? 'checked' : ''}><span>${esc(sw)}</span></label>`).join('')}</div>
    <label>Notiz<textarea name="notiz" rows="3">${esc(f.notiz)}</textarea></label>
    ${alt ? '<button type="button" class="knopf gefahr breit" id="weg">Flug löschen</button>' : ''}`, sichern);

  const feld = n => b.q(`[name=${n}]`);
  const akkuFeldNeu = wahl => {
    const m = modellVon(feld('modell').value);
    b.q('#akkuFeld').innerHTML = m?.akkus?.length
      ? `<div class="leise" style="margin-bottom:6px">Akku (ein Zyklus je Flug)</div><div style="margin-bottom:10px">${akkuChips(m, wahl ?? akkuAuswahl(m.id), 'akkubox')}</div>` : '';
  };
  let telStand = alt?.telemetrieId ?? '';
  const telFeldNeu = () => {
    const m = modellVon(feld('modell').value), liste = m?.telemetrie || [];
    const wahl = telStand;
    const belegt = id => S.fluege.some(x => x.telemetrieId === id && x.id !== alt?.id);
    b.q('#telFeld').innerHTML = liste.length ? `<label>Telemetrie zu diesem Flug<select id="telWahl"><option value="">– keine –</option>${liste.map(t => `<option value="${esc(t.id)}" ${t.id === wahl ? 'selected' : ''}>${esc(telText(t))}${belegt(t.id) ? ' (schon zugeordnet)' : ''}</option>`).join('')}</select></label>
      <div id="telInfo"></div>` : '';
    telInfoNeu();
  };
  const telInfoNeu = () => {
    const w = b.el.querySelector('#telWahl'), t = w && modellVon(feld('modell').value)?.telemetrie?.find(x => x.id === w.value);
    if (b.el.querySelector('#telInfo')) b.q('#telInfo').innerHTML = t ? `${kennzahlenHtml(t)}<button type="button" class="knopf zweit breit" id="telZeigen" style="margin-bottom:10px">Diagramm anzeigen</button>` : '';
    const z = b.el.querySelector('#telZeigen'); if (z) z.onclick = () => telemetrieAnzeigen(feld('modell').value, w.value);
  };
  const zeit = n => zeitLesen(feld(n).value);
  const schluessel = () => `${feld('datum').value}|${zeit('von')}|${zeit('bis')}`;
  // Von Hand geänderter Name: ohne Koordinaten, Wind und Sonne gelten dann für den gemerkten Standort.
  const flugOrt = () => {
    const name = feld('ort').value.trim();
    return !name ? null : name === f.ort?.name ? f.ort : { name, lat: null, lon: null };
  };
  const altSchluessel = alt ? `${alt.datum}|${alt.von}|${alt.bis}` : '';
  let windStand = { schluessel: '', wind: null, fehler: '', versprechen: null };

  function windHolen() {
    const datum = feld('datum').value, von = zeit('von'), bis = zeit('bis') || von;
    const s = schluessel();
    if (windStand.schluessel === s && !windStand.fehler) return windStand.versprechen;
    windStand = { schluessel: s, wind: null, fehler: '', versprechen: Promise.resolve() };
    if (s === altSchluessel && alt.wind) { windStand.wind = alt.wind; return windStand.versprechen; }
    if (!datum || !von || minuten(bis) < minuten(von)) return windStand.versprechen;
    const stand = windStand;
    stand.laedt = true;
    stand.versprechen = windFuerFlug(datum, von, bis, flugOrt())
      .then(w => { stand.wind = w; })
      .catch(e => { stand.fehler = e.message; })
      .finally(() => { stand.laedt = false; if (stand === windStand && b.el.isConnected) windZeigen(); });
    return stand.versprechen;
  }
  function windZeigen() {
    const m = modellVon(feld('modell').value), w = windStand.wind;
    let html;
    if (w) {
      const status = bewerte(w, m?.maxWind);
      const kopf = { rot: '⚠️ Wind über dem Limit des Modells!', gruen: 'Wind innerhalb des Limits', grau: m?.maxWind == null ? 'Kein Windlimit beim Modell eingetragen' : 'Winddaten unvollständig' }[status];
      html = `<div class="hinweis ${status}"><strong>${kopf}</strong>Wind bis ${kmh(w.mittel)} km/h, Böen bis ${kmh(w.boe)} km/h${m?.maxWind != null ? `, Limit ${zahlText(m.maxWind)} km/h` : ''}<br><small>${esc(w.ort)}</small></div>`;
    } else {
      html = `<div class="hinweis grau">${windStand.laedt ? 'Winddaten werden geladen …' : esc(windStand.fehler || 'Keine Winddaten')}</div>`;
    }
    b.q('#flugWind').innerHTML = html;
  }
  function aktualisieren() {
    b.q('#neuName').hidden = feld('pilot').value !== 'neu';
    const von = zeit('von'), bis = zeit('bis'), datum = feld('datum').value;
    const d = von && bis ? minuten(bis) - minuten(von) : null;
    b.q('#dauer').textContent = d == null ? '–' : d > 0 ? dauerText(d) : '„Bis“ muss nach „Von“ liegen';
    b.q('#flugRegel').innerHTML = datum ? regelHtml(pruefeRegel(datum, von, bis, flugOrt())) : '';
  }
  async function sichern() {
    const datum = feld('datum').value, von = zeit('von'), bis = zeit('bis');
    let pilotId = feld('pilot').value;
    const neuerName = feld('pilotName').value.trim();
    if (pilotId === 'neu' && !neuerName) return formFehler(b, 'Bitte den Namen des Piloten eingeben.');
    if (!modellVon(feld('modell').value)) return formFehler(b, 'Bitte ein Flugzeug wählen.');
    if (!datum) return formFehler(b, 'Bitte den Tag wählen.');
    if (datum > heuteText()) return formFehler(b, 'Der Tag liegt in der Zukunft.');
    if (!von || !bis) return formFehler(b, 'Bitte „Von“ und „Bis“ als Uhrzeit eingeben, z. B. 1630 oder 16:30.');
    if (minuten(bis) <= minuten(von)) return formFehler(b, '„Bis“ muss nach „Von“ liegen. Flüge über Mitternacht bitte als zwei Flüge erfassen.');
    await windHolen();
    const m = modellVon(feld('modell').value);
    // Wurden Tag und Zeit nicht geändert, bleiben gespeicherte Winddaten erhalten.
    const unveraendert = alt && schluessel() === altSchluessel && alt.modellId === m.id;
    const regel = pruefeRegel(datum, von, bis, flugOrt());
    const limit = unveraendert && alt.wind && windStand.wind === alt.wind ? alt.wind.limit : m.maxWind;
    const wind = windStand.wind ? { ...windStand.wind, limit } : null;
    const status = bewerte(wind, limit);
    const warnungen = [];
    if (regel.verstoss) warnungen.push(`${regel.titel}\n${regel.text}`);
    if (warnt(status)) warnungen.push(`⚠️ Wind ${kmh(wind.mittel)} km/h überschreitet das Limit von „${m.name}“ (${zahlText(limit)} km/h).`);
    if (warnungen.length && !unveraendert) {
      if (!await frage(`${warnungen.join('\n\n')}\n\nFlug trotzdem speichern?`, 'Speichern')) return false;
    }
    if (pilotId === 'neu') {
      const vorhanden = S.pilots.find(p => p.name.toLowerCase() === neuerName.toLowerCase());
      pilotId = vorhanden?.id ?? neueId();
      if (!vorhanden) await speichern('pilots', { id: pilotId, name: neuerName });
    }
    const telId = b.el.querySelector('#telWahl')?.value || '';
    const stich = [...b.el.querySelectorAll('.stichbox:checked')].map(x => x.value);
    const akkus = [...b.el.querySelectorAll('.akkubox:checked')].map(x => x.value).filter(id => m.akkus?.some(a => a.id === id));
    await speichern('fluege', { id: alt?.id ?? neueId(), pilotId, modellId: m.id, datum, von, bis, notiz: feld('notiz').value.trim(), wind, ort: flugOrt(), ...(akkus.length ? { akkus } : {}), ...(telId ? { telemetrieId: telId } : {}), ...(stich.length ? { stichworte: stich } : {}) });
    // Neuer Flug eines anderen Piloten: Auswahl "Wer fliegt?" mitziehen, damit der Eintrag sichtbar ist.
    const auswahl = !alt && aktiverPilot() ? pilotId : S.config.aktiverPilot;
    await configSpeichern({ letzterPilot: pilotId, letztesModell: m.id, aktiverPilot: auswahl, akkuWahl: { ...S.config.akkuWahl, [m.id]: akkus }, ...(alt ? {} : { aktivesModell: m.id }),
      ...(vorgabe?.ausTimer ? { timer: null } : {}) });
    if (!alt) { S.jahr = datum.slice(0, 4); S.suche = ''; }
  }

  b.q('form').addEventListener('input', aktualisieren);
  b.q('form').addEventListener('change', e => {
    // Erst nach dem Verlassen des Feldes umformatieren, nie während des Tippens.
    if (['von', 'bis'].includes(e.target.name)) e.target.value = zeitLesen(e.target.value) || e.target.value;
    if (e.target.name === 'modell') { akkuFeldNeu(alt && alt.modellId === e.target.value ? alt.akkus || [] : undefined); telStand = ''; telFeldNeu(); }
    if (e.target.id === 'telWahl') { telStand = e.target.value; telInfoNeu(); }
    aktualisieren();
    if (['datum', 'von', 'bis'].includes(e.target.name)) windHolen();
    windZeigen();
  });
  b.el.querySelectorAll('[data-jetzt]').forEach(k => k.onclick = e => {
    e.preventDefault();
    feld(k.dataset.jetzt).value = uhrText(new Date());
    aktualisieren(); windHolen(); windZeigen();
  });
  if (alt) b.q('#weg').onclick = async () => {
    if (!await frage('Diesen Flug wirklich löschen?', 'Löschen')) return;
    await loeschen('fluege', alt.id);
    b.schliessen(); render();
  };
  akkuFeldNeu(alt ? alt.akkus || [] : vorgabe?.akkus);
  telFeldNeu();
  aktualisieren(); windHolen(); windZeigen();
}

function bildVerkleinern(datei, maxKante = 1280) {
  return new Promise((ok, fehler) => {
    const url = URL.createObjectURL(datei), img = new Image();
    img.onload = () => {
      const f = Math.min(1, maxKante / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * f));
      c.height = Math.max(1, Math.round(img.naturalHeight * f));
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      ok(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); fehler(new Error('Das Bild konnte nicht gelesen werden.')); };
    img.src = url;
  });
}

function modellFormular(id, danach) {
  const alt = modellVon(id);
  const m = alt || { name: '', kategorie: KATEGORIEN[0], bild: '', notiz: '' };
  let bild = m.bild || '', bildLaedt = Promise.resolve();
  const zahlFeld = (name, titel, wert) => `<label>${titel}<input name="${name}" inputmode="decimal" value="${wert != null ? esc(String(wert).replace('.', ',')) : ''}"></label>`;
  const b = blatt(alt ? 'Modell bearbeiten' : 'Neues Modell', `
    <label>Name des Modells<input name="name" value="${esc(m.name)}" autocomplete="off"></label>
    <label>Kategorie<select name="kategorie">${KATEGORIEN.map(k => `<option ${k === m.kategorie ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></label>
    <div id="vorschau"></div>
    <div class="knopfreihe" style="margin-bottom:12px"><label class="knopf zweit" style="flex:1;margin:0;text-align:center;font-size:16px;color:var(--text)">Foto aufnehmen / wählen<input type="file" id="foto" accept="image/*" hidden></label>
    <button type="button" class="knopf gefahr" id="fotoWeg" style="flex:0 0 auto">Foto entfernen</button></div>
    <div class="paar">${zahlFeld('spannweite', 'Spannweite / Rotor-Ø (cm)', m.spannweite)}${zahlFeld('laenge', 'Länge (cm)', m.laenge)}
    ${zahlFeld('gewicht', 'Gewicht (g)', m.gewicht)}${zahlFeld('maxWind', 'Max. Wind (km/h)', m.maxWind)}</div>
    ${zahlFeld('wartungAlle', 'Wartung alle … Flugstunden (leer = keine Erinnerung)', m.wartungAlle)}
    <label>Notiz<textarea name="notiz" rows="3">${esc(m.notiz)}</textarea></label>`, async () => {
    await bildLaedt;
    const wert = n => b.q(`[name=${n}]`).value;
    const name = wert('name').trim();
    if (!name) return formFehler(b, 'Bitte einen Namen eingeben.');
    const zahlen = {};
    for (const n of ['spannweite', 'laenge', 'gewicht', 'maxWind', 'wartungAlle']) {
      zahlen[n] = zahlLesen(wert(n));
      if (Number.isNaN(zahlen[n])) return formFehler(b, 'Bitte bei Größe, Gewicht, Wind und Wartung nur Zahlen eingeben, z. B. 2500 oder 12,5.');
    }
    const neu = { ...alt, id: alt?.id ?? neueId(), name, kategorie: wert('kategorie'), bild, notiz: wert('notiz').trim(), ...zahlen };
    await speichern('modelle', neu);
    if (danach) danach(neu.id);
  });
  const zeigen = () => {
    b.q('#vorschau').innerHTML = bild ? `<img class="grossbild" src="${esc(bild)}" alt="Foto des Modells">` : '';
    b.q('#fotoWeg').hidden = !bild;
  };
  b.q('#foto').onchange = e => {
    const datei = e.target.files[0];
    if (!datei) return;
    bildLaedt = bildVerkleinern(datei).then(d => { bild = d; zeigen(); }).catch(f => { formFehler(b, f.message); });
    e.target.value = '';
  };
  b.q('#fotoWeg').onclick = () => { bild = ''; zeigen(); };
  zeigen();
}

function modellDetail(id) {
  const m = modellVon(id);
  if (!m) return;
  S.telemetrieModell = id;
  const eigene = S.fluege.filter(f => f.modellId === id).sort(neuesteZuerst);
  const s = modellWind(m);
  const zeile = (k, v) => `<tr><td>${k}</td><td>${esc(v)}</td></tr>`;
  const b = blatt(m.name, `
    ${m.bild ? `<img class="grossbild" src="${esc(m.bild)}" alt="Foto von ${esc(m.name)}">` : ''}
    <div class="hinweis ${s.status}"><strong>${esc(s.text)}</strong>${windHeute() ? `Jetzt ${kmh(windHeute().jetzt.mittel)} km/h, Böen ${kmh(windHeute().jetzt.boe)} km/h` : ''}</div>
    <div class="karte"><table>${zeile('Kategorie', m.kategorie)}${zeile('Spannweite / Rotor-Ø', zahlText(m.spannweite, 'cm'))}${zeile('Länge', zahlText(m.laenge, 'cm'))}
    ${zeile('Gewicht', zahlText(m.gewicht, 'g'))}${zeile('Max. Wind', zahlText(m.maxWind, 'km/h'))}${zeile('Flüge', eigene.length)}${zeile('Flugzeit gesamt', dauerText(summe(eigene)))}</table>
    ${m.notiz ? `<p style="white-space:pre-wrap">${esc(m.notiz)}</p>` : ''}</div>
    ${auswertungHtml(eigene)}${wartungHtml(m, eigene)}${akkuHtml(m)}${telemetrieHtml(m)}
    <button type="button" class="knopf breit" id="aendern">Bearbeiten</button>
    <button type="button" class="knopf gefahr breit" id="weg">Modell löschen</button>
    ${eigene.length ? `<h2>Letzte Flüge</h2><div class="liste">${eigene.slice(0, 10).map(f => `<div class="zeile"><span class="mitte"><strong>${esc(datumText(f.datum))}</strong><small>${esc(pilotVon(f.pilotId)?.name ?? '')}</small></span><span class="rechts">${esc(f.von)}–${esc(f.bis)}<small>${dauerText(flugMinuten(f))}</small></span></div>`).join('')}</div>` : ''}`);
  b.q('#aendern').onclick = () => { b.schliessen(); modellFormular(id, modellDetail); };
  // Änderungen an Wartung und Akkus: speichern und das Blatt an gleicher Stelle neu öffnen.
  const aendere = async fn => {
    const y = b.q('form').scrollTop;
    await speichern('modelle', fn(modellVon(id)));
    b.schliessen(); render();
    modellDetail(id).q('form').scrollTop = y;
  };
  b.q('#wartungNeu').onclick = () => {
    const w = blatt('Wartung eintragen', `<label>Datum<input type="date" name="datum" value="${heuteText()}"></label>
      <label>Was wurde gemacht? (optional)<textarea name="notiz" rows="3"></textarea></label>`, async () => {
      const datum = w.q('[name=datum]').value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) return formFehler(w, 'Bitte ein Datum wählen.');
      const notiz = w.q('[name=notiz]').value.trim();
      w.schliessen();
      await aendere(x => ({ ...x, wartung: [...(x.wartung || []), { datum, notiz }] }));
      return false;
    });
  };
  b.el.querySelectorAll('[data-wweg]').forEach(k => k.onclick = async () => {
    if (!await frage('Diesen Wartungseintrag löschen?', 'Löschen')) return;
    await aendere(x => ({ ...x, wartung: (x.wartung || []).filter(w => `${w.datum}|${w.notiz}` !== k.dataset.wweg) }));
  });
  b.el.querySelectorAll('[data-akku]').forEach(k => k.onclick = () => aendere(x => ({ ...x,
    akkus: x.akkus.map(a => a.id === k.dataset.akku ? { ...a, zyklen: Math.max(0, a.zyklen + Number(k.dataset.d)) } : a) })));
  b.el.querySelectorAll('[data-akkuweg]').forEach(k => k.onclick = async () => {
    const a = (m.akkus || []).find(a => a.id === k.dataset.akkuweg);
    if (!await frage(`Akku „${a?.name}“ löschen?`, 'Löschen')) return;
    await aendere(x => ({ ...x, akkus: x.akkus.filter(a => a.id !== k.dataset.akkuweg) }));
  });
  b.el.querySelectorAll('[data-tz]').forEach(k => k.onclick = () => telemetrieAnzeigen(id, k.dataset.tz));
  b.el.querySelectorAll('[data-tzweg]').forEach(k => k.onclick = async () => {
    if (!await frage('Diese Telemetrie-Daten löschen?', 'Löschen')) return;
    for (const fl of S.fluege.filter(f => f.telemetrieId === k.dataset.tzweg)) { const { telemetrieId, ...rest } = fl; await speichern('fluege', rest); }
    await aendere(x => ({ ...x, telemetrie: (x.telemetrie || []).filter(t => t.id !== k.dataset.tzweg) }));
  });
  b.q('#akkuNeu').onclick = () => {
    const w = blatt('Akku hinzufügen', `<label>Name (z. B. „4S 5000 Nr. 1“)<input name="name" autocomplete="off"></label>
      <div class="paar"><label>Bisherige Zyklen<input name="zyklen" inputmode="numeric" value="0"></label><label>Max. Zyklen (optional)<input name="max" inputmode="numeric"></label></div>`, async () => {
      const name = w.q('[name=name]').value.trim();
      const zyklen = zahlLesen(w.q('[name=zyklen]').value), max = zahlLesen(w.q('[name=max]').value);
      if (!name) return formFehler(w, 'Bitte einen Namen eingeben.');
      if (Number.isNaN(zyklen) || Number.isNaN(max) || (zyklen ?? 0) < 0 || (max ?? 1) <= 0) return formFehler(w, 'Bitte bei den Zyklen nur ganze Zahlen eingeben.');
      w.schliessen();
      await aendere(x => ({ ...x, akkus: [...(x.akkus || []), { id: neueId(), name, zyklen: Math.round(zyklen ?? 0), max: max == null ? null : Math.round(max) }] }));
      return false;
    });
  };
  b.q('#weg').onclick = async () => {
    if (S.config.timer?.modellId === id) return frage('Mit diesem Modell läuft gerade der Timer.', 'OK', false);
    if (eigene.length) return frage(`„${m.name}“ hat ${eigene.length} gespeicherte Flüge und kann deshalb nicht gelöscht werden. Lösche zuerst diese Flüge.`, 'OK', false);
    if (!await frage(`Modell „${m.name}“ wirklich löschen?`, 'Löschen')) return;
    await loeschen('modelle', id);
    b.schliessen(); render();
  };
  return b;
}

function pilotFormular(id, danach) {
  const alt = pilotVon(id);
  const b = blatt(alt ? 'Pilot bearbeiten' : 'Neuer Pilot', `<label>Name<input name="name" value="${esc(alt?.name)}" autocomplete="off"></label>
    ${alt ? '<button type="button" class="knopf gefahr breit" id="weg">Pilot löschen</button>' : ''}`, async () => {
    const name = b.q('[name=name]').value.trim();
    if (!name) return formFehler(b, 'Bitte einen Namen eingeben.');
    if (S.pilots.some(p => p.id !== alt?.id && p.name.toLowerCase() === name.toLowerCase())) return formFehler(b, 'Diesen Piloten gibt es schon.');
    const neu = { id: alt?.id ?? neueId(), name };
    await speichern('pilots', neu);
    if (danach) await danach(neu.id);
  });
  if (alt) b.q('#weg').onclick = async () => {
    const n = S.fluege.filter(f => f.pilotId === id).length;
    if (S.config.timer?.pilotId === id) return frage('Für diesen Piloten läuft gerade der Timer.', 'OK', false);
    if (n) return frage(`„${alt.name}“ hat ${n} gespeicherte Flüge und kann deshalb nicht gelöscht werden.`, 'OK', false);
    if (!await frage(`Pilot „${alt.name}“ wirklich löschen?`, 'Löschen')) return;
    await loeschen('pilots', id);
    b.schliessen(); render();
  };
}

/* ---------- Standort ---------- */
async function ortSetzen(ort) {
  await configSpeichern({ ort });
  S.heute = null; S.windFehler = '';
  render();
  windLaden(true);
}
/** Ortsname zur gerade gemessenen Position. Der Dienst darf laut seinen Nutzungsregeln
    nur mit der aktuellen Position dieses Geräts aufgerufen werden, nie mit gespeicherten Koordinaten. */
async function ortsname(lat, lon) {
  const j = await holeJson('https://api.bigdatacloud.net/data/reverse-geocode-client?' +
    new URLSearchParams({ latitude: lat, longitude: lon, localityLanguage: 'de' }));
  const teile = [...new Set([j.locality, j.city].filter(Boolean))];
  return teile.join(', ') || j.principalSubdivision || '';
}
function entfernungMeter(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lon - a.lon) * rad * Math.cos((a.lat + b.lat) / 2 * rad), y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * 6371000;
}

let gpsLaeuft = false;
function gpsOrt() {
  if (!navigator.geolocation) return meldung('Standort wird nicht unterstützt.');
  if (gpsLaeuft) return;
  gpsLaeuft = true;
  meldung('Standort wird ermittelt …');
  navigator.geolocation.getCurrentPosition(async p => {
    try {
      const { latitude: lat, longitude: lon, accuracy } = p.coords;
      const vorher = S.config.ort;
      const ort = { name: `${lat.toFixed(4)}, ${lon.toFixed(4)}`, lat, lon, genauigkeit: Math.round(accuracy), zeit: Date.now() };
      // Selbst vergebenen Namen behalten, solange man am selben Platz ist.
      const gleicherPlatz = vorher?.eigenerName && entfernungMeter(vorher, ort) < 500;
      if (gleicherPlatz) Object.assign(ort, { name: vorher.name, eigenerName: true });
      await ortSetzen(ort);   // Position sofort merken, auch ohne Internet
      if (gleicherPlatz) return meldung(`Standort gemerkt: ${ort.name}`);
      let name = '';
      try { name = await ortsname(lat, lon); } catch (e) { console.warn('Ortsname:', e.message); }
      if (S.config.ort?.zeit !== ort.zeit || S.config.ort.eigenerName) return;   // inzwischen geändert
      if (!name) return meldung('Standort gemerkt. Für den Ortsnamen mit Internet erneut tippen.');
      await configSpeichern({ ort: { ...S.config.ort, name } });
      render();
      meldung(`Standort gemerkt: ${name}`);
    } catch (e) {
      console.error(e); meldung('Standort konnte nicht gespeichert werden.');
    } finally { gpsLaeuft = false; }
  }, fehler => {
    gpsLaeuft = false;
    if (fehler.code === 1) frage('Der Zugriff auf den Standort wurde nicht erlaubt.\n\nAuf dem iPhone: Einstellungen > Datenschutz & Sicherheit > Ortungsdienste einschalten und für Safari-Websites bzw. FlugDaten „Beim Verwenden“ erlauben. Dann die App neu öffnen.', 'OK', false);
    else meldung('Standort nicht verfügbar. Bitte im Freien erneut versuchen.');
  }, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 });
}

function ortUmbenennen() {
  if (!S.config.ort) return;
  const b = blatt('Namen des Standorts', `<label>Name<input name="name" value="${esc(S.config.ort.name)}" autocomplete="off"></label>`, async () => {
    const name = b.q('[name=name]').value.trim();
    if (!name) return formFehler(b, 'Bitte einen Namen eingeben.');
    await configSpeichern({ ort: { ...S.config.ort, name, eigenerName: true } });
  });
}
function ortSuche() {
  let treffer = [];
  const b = blatt('Ort suchen', `<label>Ortsname<input name="suche" type="search" enterkeyhint="search" autocomplete="off" placeholder="z. B. Wolfsburg"></label>
    <button type="button" class="knopf breit" id="los">Suchen</button><div id="treffer" style="margin-top:12px"></div>`);
  const suchen = async () => {
    const name = b.q('[name=suche]').value.trim();
    if (name.length < 2) return;
    const ziel = b.q('#treffer');
    ziel.innerHTML = '<p class="leer">Suche …</p>';
    try {
      const json = await holeJson('https://geocoding-api.open-meteo.com/v1/search?' + new URLSearchParams({ name, count: 10, language: 'de' }));
      treffer = json.results || [];
      ziel.innerHTML = treffer.length ? `<div class="liste">${treffer.map((t, i) => `<button type="button" class="zeile" data-i="${i}"><span class="mitte"><strong>${esc(t.name)}</strong><small>${esc([t.admin3, t.admin1, t.country].filter(Boolean).join(', '))}</small></span></button>`).join('')}</div>` : '<p class="leer">Nichts gefunden.</p>';
    } catch (e) { ziel.innerHTML = `<div class="fehler">${esc(e.message)}</div>`; }
  };
  b.q('#los').onclick = suchen;
  b.q('form').onsubmit = e => { e.preventDefault(); suchen(); };
  b.q('#treffer').onclick = e => {
    const k = e.target.closest('[data-i]');
    if (!k) return;
    const t = treffer[k.dataset.i];
    b.schliessen();
    ortSetzen({ name: t.name, lat: t.latitude, lon: t.longitude });
  };
}

/* ---------- Export und Sicherung ---------- */
async function dateiAusgeben(name, typ, inhalt) {
  const datei = new File([inhalt], name, { type: typ });
  // Das Teilen-Menü nur auf Geräten mit Touchscreen (iPhone, iPad). Am Mac wird die Datei direkt in „Downloads“ gespeichert.
  if (navigator.maxTouchPoints > 1 && navigator.canShare?.({ files: [datei] })) {
    try { await navigator.share({ files: [datei] }); return true; }
    catch (e) { if (e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(datei);
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return true;
}
/** Druckansicht der gefilterten Flüge. In Safari: Teilen > Drucken bzw. "Als PDF sichern". */
function drucken() {
  const zeilen = gefiltert().sort((a, b) => a.datum.localeCompare(b.datum) || a.von.localeCompare(b.von));
  const pilot = pilotVon(S.uPilot)?.name ?? 'Alle Piloten';
  $('#druck').innerHTML = `<h1>Flugliste</h1><p>${esc(pilot)} · ${esc({ heute: 'Heute', woche: 'Letzte 7 Tage', monat: 'Dieser Monat', jahr: 'Dieses Jahr', alle: 'Gesamt' }[S.zeitraum])} · ${zeilen.length} Flüge · ${dauerText(summe(zeilen))}</p>
    <table><tr><th>Tag</th><th>Pilot</th><th>Flugzeug</th><th>Von–Bis</th><th>Dauer</th><th>Wind/Böen</th><th>Standort</th></tr>${zeilen.map(f => `<tr><td>${esc(datumText(f.datum))}</td><td>${esc(pilotVon(f.pilotId)?.name ?? '')}</td>
    <td>${esc(modellVon(f.modellId)?.name ?? '')}</td><td>${esc(f.von)}–${esc(f.bis)}</td><td>${dauerText(flugMinuten(f))}</td><td>${f.wind ? `${kmh(f.wind.mittel)}/${kmh(f.wind.boe)} km/h` : ''}</td><td>${esc(f.ort?.name ?? '')}</td></tr>`).join('')}</table>`;
  window.print();
}
function csvExport() {
  const zelle = v => {
    let t = String(v ?? '');
    if (/^[=+\-@]/.test(t) && !/^-\d+([.,]\d+)?$/.test(t)) t = "'" + t;   // verhindert, dass Excel Text als Formel ausführt
    return `"${t.replace(/"/g, '""')}"`;
  };
  const kopf = ['Tag', 'Pilot', 'Flugzeug', 'Kategorie', 'Von', 'Bis', 'Dauer (min)', 'Wind max (km/h)', 'Böen max (km/h)', 'Limit (km/h)', 'Flugzeitregel', 'Standort', 'Notiz', 'Akkus', 'Max. Höhe (m)', 'Bestes Steigen (m/s)', 'Stärkstes Sinken (m/s)', 'Spannung A3 min (V)', 'Spannung A2 min (V)', 'Empfang TRSS min', 'Stichworte'];
  const zeilen = gefiltert().sort(neuesteZuerst).map(f => {
    const m = modellVon(f.modellId);
    const z = v => v == null ? '' : String(v).replace('.', ',');
    return [datumText(f.datum), pilotVon(f.pilotId)?.name, m?.name, m?.kategorie, f.von, f.bis, flugMinuten(f), z(f.wind?.mittel), z(f.wind?.boe), z(f.wind?.limit), pruefeRegel(f.datum, f.von, f.bis, f.ort).verstoss, f.ort?.name, f.notiz, (f.akkus || []).map(id => m?.akkus?.find(a => a.id === id)?.name).filter(Boolean).join(' + '),
      z(flugKennzahl(f, 'Max. Höhe')), z(flugKennzahl(f, 'Bestes Steigen')), z(flugKennzahl(f, 'Stärkstes Sinken')), z(flugKennzahl(f, 'Spannung A3 min.')), z(flugKennzahl(f, 'Spannung A2 min.')), z(flugKennzahl(f, 'Empfang (TRSS) min.')), (f.stichworte || []).join(' + ')];
  });
  dateiAusgeben(`Fluege_${heuteText()}.csv`, 'text/csv', '﻿' + [kopf, ...zeilen].map(z => z.map(zelle).join(';')).join('\r\n'));
}
async function sicherungExportieren() {
  const daten = { app: 'FlugDatenErfassung', version: 1, erstellt: new Date().toISOString(), pilots: S.pilots, modelle: S.modelle, fluege: S.fluege, config: ohneGeheimnisse(S.config) };
  if (await dateiAusgeben(`FlugDaten_Sicherung_${heuteText()}_${uhrText(new Date()).replace(':', '')}.json`, 'application/json', JSON.stringify(daten))) {
    await configSpeichern({ letzteSicherung: heuteText() });
    render();
  }
}

/** Prüft eine Sicherungsdatei und übernimmt nur bekannte Felder mit gültigen Werten. */
function wartungUndAkkus(m) {
  const zahl = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
  const wartung = (Array.isArray(m.wartung) ? m.wartung : []).filter(w => /^\d{4}-\d{2}-\d{2}$/.test(w?.datum))
    .map(w => ({ datum: w.datum, notiz: typeof w.notiz === 'string' ? w.notiz : '' }));
  const akkus = (Array.isArray(m.akkus) ? m.akkus : []).filter(a => typeof a?.id === 'string' && a.id && typeof a.name === 'string' && a.name)
    .map(a => ({ id: a.id, name: a.name, zyklen: Math.max(0, Math.round(zahl(a.zyklen) ?? 0)), max: zahl(a.max) }));
  const tel = (Array.isArray(m.telemetrie) ? m.telemetrie : []).slice(0, 25).map(t => {
    if (typeof t?.id !== 'string' || !t.id || !t.kanaele || typeof t.kanaele !== 'object') return null;
    const kanaele = {};
    for (const [n, k] of Object.entries(t.kanaele).slice(0, 60)) {
      if (!Array.isArray(k?.w) || k.w.length < 2 || k.w.length > 3000 || !k.w.every(v => typeof v === 'number' && Number.isFinite(v))) continue;
      kanaele[n.slice(0, 60)] = { w: k.w, min: zahl(k.min) ?? Math.min(...k.w), max: zahl(k.max) ?? Math.max(...k.w), mittel: zahl(k.mittel) ?? 0 };
    }
    if (!Object.keys(kanaele).length) return null;
    return { id: t.id, name: typeof t.name === 'string' ? t.name.slice(0, 80) : 'Telemetrie', datum: /^\d{4}-\d{2}-\d{2}$/.test(t.datum) ? t.datum : '',
      start: typeof t.start === 'string' ? t.start.slice(0, 8) : '', dauer: zahl(t.dauer) ?? 0, kanaele };
  }).filter(Boolean);
  return { ...(wartung.length ? { wartung } : {}), ...(akkus.length ? { akkus } : {}), ...(tel.length ? { telemetrie: tel } : {}) };
}
function sicherungPruefen(d) {
  const ungueltig = () => { throw new Error('Das ist keine gültige Sicherung von FlugDatenErfassung.'); };
  if (!d || d.app !== 'FlugDatenErfassung' || !LISTEN.every(n => Array.isArray(d[n]))) ungueltig();
  const text = v => typeof v === 'string' ? v : '';
  const pflicht = v => typeof v === 'string' && v ? v : ungueltig();
  const zahl = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
  const muster = (v, r) => r.test(v) ? v : ungueltig();
  const zeitstempel = x => zahl(x.geaendert) === null ? {} : { geaendert: x.geaendert };
  const pilots = d.pilots.map(p => ({ id: pflicht(p.id), name: pflicht(p.name), ...zeitstempel(p) }));
  const modelle = d.modelle.map(m => ({
    id: pflicht(m.id), name: pflicht(m.name), kategorie: KATEGORIEN.includes(m.kategorie) ? m.kategorie : ungueltig(),
    bild: /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(m.bild) ? m.bild : '', notiz: text(m.notiz),
    spannweite: zahl(m.spannweite), laenge: zahl(m.laenge), gewicht: zahl(m.gewicht), maxWind: zahl(m.maxWind), wartungAlle: zahl(m.wartungAlle), ...zeitstempel(m),
    ...wartungUndAkkus(m)
  }));
  const zeit = /^([01]\d|2[0-3]):[0-5]\d$/;
  const fluege = d.fluege.map(f => ({
    id: pflicht(f.id), pilotId: pflicht(f.pilotId), modellId: pflicht(f.modellId), ...zeitstempel(f),
    ...(Array.isArray(f.akkus) && f.akkus.some(x => typeof x === 'string') ? { akkus: f.akkus.filter(x => typeof x === 'string') } : {}),
    ...(typeof f.telemetrieId === 'string' && f.telemetrieId ? { telemetrieId: f.telemetrieId.slice(0, 80) } : {}),
    ...(Array.isArray(f.stichworte) && f.stichworte.some(x => typeof x === 'string' && x) ? { stichworte: f.stichworte.filter(x => typeof x === 'string' && x).slice(0, 12).map(x => x.slice(0, 40)) } : {}),
    datum: muster(f.datum, /^\d{4}-\d{2}-\d{2}$/), von: muster(f.von, zeit), bis: muster(f.bis, zeit), notiz: text(f.notiz),
    wind: f.wind ? { mittel: zahl(f.wind.mittel), boe: zahl(f.wind.boe), limit: zahl(f.wind.limit), ort: text(f.wind.ort) } : null,
    ort: text(f.ort?.name) ? { name: f.ort.name, ...(zahl(f.ort.lat) !== null && zahl(f.ort.lon) !== null ? { lat: f.ort.lat, lon: f.ort.lon } : { lat: null, lon: null }) } : null
  }));
  const c = d.config || {}, o = c.ort;
  const config = { id: 'config', letzterPilot: text(c.letzterPilot), letztesModell: text(c.letztesModell), aktiverPilot: text(c.aktiverPilot), aktivesModell: text(c.aktivesModell), letzteSicherung: text(c.letzteSicherung).match(/^\d{4}-\d{2}-\d{2}$/)?.[0] ?? '' };
  if (o && zahlOk(o.lat) && zahlOk(o.lon)) config.ort = { name: text(o.name), lat: o.lat, lon: o.lon,
    ...(zahlOk(o.zeit) && zahlOk(o.genauigkeit) ? { zeit: o.zeit, genauigkeit: o.genauigkeit } : {}), ...(o.eigenerName === true ? { eigenerName: true } : {}) };
  const pl = c.platz;
  if (pl && zahlOk(pl.lat) && zahlOk(pl.lon) && zahlOk(pl.radius) && pl.radius > 0) config.platz = { name: text(pl.name), lat: pl.lat, lon: pl.lon, radius: pl.radius };
  config.geloescht = Object.fromEntries(Object.entries(c.geloescht || {}).filter(([, v]) => zahl(v) !== null));
  config.alias = Object.fromEntries(Object.entries(c.alias || {}).filter(([, v]) => text(v)));
  return { pilots, modelle, fluege, config };
  function zahlOk(v) { return zahl(v) !== null; }
}
/* ---------- Zusammenführen ---------- */
/** Inhalt eines Eintrags zum Vergleichen: ohne Änderungszeit und leere Felder, Schlüssel sortiert. */
function inhalt(o) {
  const ohneLeer = v => Array.isArray(v) ? v.map(ohneLeer) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().filter(k => k !== 'geaendert' && v[k] != null && v[k] !== '' && !(Array.isArray(v[k]) && !v[k].length)).map(k => [k, ohneLeer(v[k])]))
    : v;
  return JSON.stringify(ohneLeer(o));
}

/**
 * Führt die Daten dieses Geräts mit denen einer Sicherung zusammen, ohne etwas zu verändern.
 * - Unbekannte Einträge werden ergänzt.
 * - Bei geänderten Einträgen gilt die neuere Fassung. Ist keine neuer, gilt die dieses Geräts.
 * - Gelöschtes bleibt gelöscht, außer es wurde danach noch geändert oder wird noch gebraucht.
 * - Auf beiden Geräten getrennt angelegte gleiche Piloten, Modelle und Flüge werden einer.
 */
function zusammenfuehren(lokal, fremd, jetzt = Date.now()) {
  // Doppelte Einträge: Jede ersetzte Kennung zeigt auf die kleinere, die bleibt (auf beiden Geräten gleich).
  const ersatz = new Map();
  const neu = id => { while (ersatz.has(id)) id = ersatz.get(id); return id; };
  const verbinde = (a, b) => { a = neu(a); b = neu(b); if (a !== b) ersatz.set(a < b ? b : a, a < b ? a : b); };
  for (const d of [lokal, fremd]) for (const [weg, bleibt] of Object.entries(d.config.alias || {})) verbinde(weg, bleibt);

  const loeschvermerke = () => {
    const g = {};
    for (const d of [lokal, fremd]) {
      for (const [id, zeit] of Object.entries(d.config.geloescht || {})) g[neu(id)] = Math.max(zeit, g[neu(id)] || 0);
    }
    return g;
  };
  let geloescht = loeschvermerke();
  const tot = x => geloescht[x.id] >= (x.geaendert || 0);

  const umEintrag = x => ({ ...x, id: neu(x.id) });
  const umFlug = f => ({ ...f, id: neu(f.id), pilotId: neu(f.pilotId), modellId: neu(f.modellId) });
  const gepaart = new Set();
  /** Findet Einträge mit verschiedener Kennung, die dasselbe meinen. */
  function paare(a, b, schluessel) {
    const inA = new Set(a.map(x => x.id)), inB = new Set(b.map(x => x.id)), frei = new Map();
    const sortiert = l => [...l].sort((p, q) => p.id < q.id ? -1 : 1);
    for (const y of sortiert(b)) {
      if (inA.has(y.id) || tot(y)) continue;
      const k = schluessel(y);
      if (!frei.has(k)) frei.set(k, []);
      frei.get(k).push(y);
    }
    for (const x of sortiert(a)) {
      if (inB.has(x.id) || tot(x)) continue;
      const y = frei.get(schluessel(x))?.shift();
      if (!y) continue;
      verbinde(x.id, y.id);
      gepaart.add(neu(x.id));
    }
  }
  paare(lokal.pilots.map(umEintrag), fremd.pilots.map(umEintrag), p => p.name.trim().toLowerCase());
  paare(lokal.modelle.map(umEintrag), fremd.modelle.map(umEintrag), m => `${m.name.trim().toLowerCase()}|${m.kategorie}`);
  paare(lokal.fluege.map(umFlug), fremd.fluege.map(umFlug), f => [f.pilotId, f.modellId, f.datum, f.von, f.bis].join('|'));
  geloescht = loeschvermerke();
  const hier = { pilots: lokal.pilots.map(umEintrag), modelle: lokal.modelle.map(umEintrag), fluege: lokal.fluege.map(umFlug) };
  const dort = { pilots: fremd.pilots.map(umEintrag), modelle: fremd.modelle.map(umEintrag), fluege: fremd.fluege.map(umFlug) };

  const konflikte = new Set();
  const leer = v => v == null || v === '' || (Array.isArray(v) && !v.length);
  /** x ist die Fassung dieses Geräts, y die aus der Datei. */
  function waehle(x, y) {
    const zx = x.geaendert || 0, zy = y.geaendert || 0;
    const sieger = zy > zx ? y : x, anderer = sieger === x ? y : x;
    const w = { ...sieger };
    // Leere Felder (z. B. fehlendes Foto) aus der anderen Fassung ergänzen, wenn keine klar neuer ist.
    if (zx === zy || gepaart.has(w.id)) {
      for (const k of Object.keys(anderer)) if (k !== 'wind' && leer(w[k]) && !leer(anderer[k])) w[k] = anderer[k];
    }
    if ('datum' in w && !w.wind && anderer.wind && ['datum', 'von', 'bis', 'modellId'].every(k => w[k] === anderer[k])) w.wind = anderer.wind;
    const widerspruch = Object.keys(x).some(k => k !== 'geaendert' && k !== 'wind' && !leer(x[k]) && !leer(y[k]) && inhalt(x[k]) !== inhalt(y[k]));
    if (zx === zy && widerspruch) {
      konflikte.add(w.id);
      // Die Entscheidung dieses Geräts gilt als neu, damit das andere sie beim nächsten Abgleich übernimmt.
      if (geloescht[w.id] === undefined) w.geaendert = jetzt;
    }
    return w;
  }
  function mische(liste) {
    const karte = new Map();
    for (const y of liste) karte.set(y.id, karte.has(y.id) ? waehle(karte.get(y.id), y) : y);
    return [...karte.values()];
  }

  const fluege = mische([...hier.fluege, ...dort.fluege]).filter(f => !tot(f));
  const t = lokal.config.timer;
  const timer = t ? { ...t, pilotId: neu(t.pilotId), modellId: neu(t.modellId) } : t;
  const gebraucht = new Set([...fluege, ...(timer ? [timer] : [])].flatMap(f => [f.pilotId, f.modellId]));
  const pilots = mische([...hier.pilots, ...dort.pilots]).filter(p => !tot(p) || gebraucht.has(p.id));
  const modelle = mische([...hier.modelle, ...dort.modelle]).filter(m => !tot(m) || gebraucht.has(m.id));
  const daten = { pilots, modelle, fluege };
  for (const n of LISTEN) for (const x of daten[n]) delete geloescht[x.id];

  const config = { ...lokal.config, geloescht, alias: Object.fromEntries([...ersatz.keys()].map(id => [id, neu(id)])) };
  for (const k of ['letzterPilot', 'aktiverPilot', 'letztesModell', 'aktivesModell']) if (config[k]) config[k] = neu(config[k]);
  if (timer) config.timer = timer;
  if (!config.ort && fremd.config.ort) config.ort = fremd.config.ort;
  if (!config.platz && fremd.config.platz) config.platz = fremd.config.platz;

  const bericht = { konflikte: konflikte.size };
  for (const n of LISTEN) {
    const vorher = new Map(hier[n].map(x => [x.id, x])), nachher = new Set(daten[n].map(x => x.id));
    bericht[n] = {
      neu: daten[n].filter(x => !vorher.has(x.id)).length,
      geaendert: daten[n].filter(x => vorher.has(x.id) && inhalt(x) !== inhalt(vorher.get(x.id))).length,
      geloescht: [...vorher.keys()].filter(id => !nachher.has(id)).length
    };
  }
  return { daten: { ...daten, config }, bericht };
}

/** Ersetzt den gesamten Datenbestand in einem Schritt. */
async function allesSchreiben(d) {
  await transaktion([...LISTEN, 'config'], t => {
    for (const n of LISTEN) { const s = t.objectStore(n); s.clear(); d[n].forEach(x => s.put(x)); }
    const c = t.objectStore('config'); c.clear(); c.put(d.config);
  });
  await datenLaden();
}

async function sicherungLesen(datei) {
  let roh;
  try { roh = JSON.parse(await datei.text()); } catch { throw new Error('Die Datei kann nicht gelesen werden.'); }
  return sicherungPruefen(roh);
}

async function sicherungMischen(datei) {
  try {
    const fremd = await sicherungLesen(datei);
    const stand = () => ({ pilots: S.pilots, modelle: S.modelle, fluege: S.fluege, config: S.config });
    const { bericht } = zusammenfuehren(stand(), fremd);
    const zeilen = [['fluege', 'Flüge'], ['modelle', 'Modelle'], ['pilots', 'Piloten']].map(([n, titel]) => {
      const b = bericht[n];
      const teile = [b.neu && `${b.neu} neu`, b.geaendert && `${b.geaendert} geändert`, b.geloescht && `${b.geloescht} gelöscht`].filter(Boolean);
      return teile.length ? `${titel}: ${teile.join(', ')}` : '';
    }).filter(Boolean);
    const konflikt = bericht.konflikte ? `\n\n${bericht.konflikte === 1 ? 'Bei 1 Eintrag' : `Bei ${bericht.konflikte} Einträgen`} ist nicht erkennbar, welche Fassung neuer ist. Es gilt die Fassung dieses Geräts.` : '';
    if (zeilen.length) {
      if (!await frage(`Zusammenführen?\n\nAuf diesem Gerät ändert sich:\n${zeilen.join('\n')}${konflikt}`, 'Zusammenführen')) return;
    }
    // Erneut berechnen: Während der Rückfrage kann z. B. noch Wind nachgetragen worden sein.
    await allesSchreiben(zusammenfuehren(stand(), fremd).daten);
    S.uPilot = ''; S.windModell = '';
    render(); windLaden();
    if (zeilen.length) meldung('Daten wurden zusammengeführt.');
    else await frage(`Auf diesem Gerät gibt es nichts zu ergänzen.${konflikt}`, 'OK', false);
  } catch (e) {
    await frage(e.message || 'Zusammenführen fehlgeschlagen.', 'OK', false);
  }
}

async function sicherungEinlesen(datei) {
  try {
    const d = await sicherungLesen(datei);
    if (!await frage(`Alles ersetzen?\n\nDie Datei enthält ${d.fluege.length} Flüge, ${d.modelle.length} Modelle, ${d.pilots.length} Piloten.\n\nAlle jetzigen Daten auf diesem Gerät gehen dabei verloren.${S.config.dropbox ? '\n\nAchtung: Der Dropbox-Abgleich ist aktiv. Die Daten aus Dropbox kommen beim nächsten Abgleich wieder dazu. Trenne dafür zuerst die Verbindung.' : ''}${S.config.timer ? '\nDie laufende Zeitmessung wird verworfen.' : ''}`, 'Ersetzen')) return;
    if (S.config.dropbox) d.config.dropbox = S.config.dropbox;
    await allesSchreiben(d);
    S.heute = null; S.uPilot = ''; S.windModell = '';
    render(); windLaden(true);
    meldung('Sicherung wurde eingelesen.');
  } catch (e) {
    await frage(e.message || 'Einlesen fehlgeschlagen.', 'OK', false);
  }
}

/* ---------- Dropbox-Abgleich ---------- */
// Die Daten liegen als eine Datei im App-Ordner des eigenen Dropbox-Kontos. Beide Geräte gleichen sich über sie ab
// (dieselbe Zusammenführung wie bei „Zusammenführen“). Anmeldung: OAuth mit PKCE, ohne Weiterleitung (Code wird eingefügt).
const DB_PFAD = '/flugdaten.json';
const base64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ohneGeheimnisse = c => { const { dropbox, dropboxWartend, ...rest } = c; return rest; };
const kanon = d => JSON.stringify([...LISTEN.map(n => [...d[n]].sort((a, b) => a.id < b.id ? -1 : 1).map(x => inhaltMitZeit(x))),
  Object.entries(d.config.geloescht || {}).sort(), Object.entries(d.config.alias || {}).sort()]);
const inhaltMitZeit = o => JSON.stringify(Object.fromEntries(Object.keys(o).sort().filter(k => o[k] != null && !(Array.isArray(o[k]) && !o[k].length)).map(k => [k, o[k]])));

async function dbToken(formular) {
  const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body: new URLSearchParams(formular) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error_description || 'Anmeldung bei Dropbox fehlgeschlagen.'), { anmeldung: true });
  return j;
}
async function dbZugriff() {
  const d = S.config.dropbox;
  if (d.access && Date.now() < d.ablauf) return d.access;
  let j;
  try { j = await dbToken({ grant_type: 'refresh_token', refresh_token: d.refresh, client_id: d.key }); }
  catch (e) { throw e.anmeldung ? Object.assign(new Error('Die Verbindung zu Dropbox ist abgelaufen. Bitte neu verbinden.'), { anmeldung: true }) : e; }
  await configSpeichern({ dropbox: { ...d, access: j.access_token, ablauf: Date.now() + (j.expires_in - 120) * 1000 } });
  return j.access_token;
}
/** Dropbox-Fehler samt dessen Meldung, damit die Ursache erkennbar ist. */
async function dbFehler(r) {
  const t = (await r.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 180);
  return new Error(`Dropbox-Fehler ${r.status}${t ? ': ' + t : ''}`);
}
async function dbHolen(token) {
  const r = await fetch('https://content.dropboxapi.com/2/files/download', { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': JSON.stringify({ path: DB_PFAD }) }, body: '' });
  if (r.status === 409) { const t = await r.text(); if (t.includes('not_found')) return null; throw new Error('Dropbox: Datei nicht lesbar. ' + t.slice(0, 160)); }
  if (!r.ok) throw await dbFehler(r);
  const meta = JSON.parse(r.headers.get('dropbox-api-result') || '{}');
  return { rev: meta.rev, meta, text: await r.text() };
}
/** false bei Konflikt (inzwischen von einem anderen Gerät geändert). */
async function dbSenden(token, text, rev) {
  const r = await fetch('https://content.dropboxapi.com/2/files/upload', { method: 'POST', body: text,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': JSON.stringify({ path: DB_PFAD, mode: rev ? { '.tag': 'update', update: rev } : 'add', autorename: false, mute: true }) } });
  if (r.status === 409) return false;
  if (!r.ok) throw await dbFehler(r);
  return true;
}
function syncStatusZeigen() {
  const e = $('#syncStatus');
  if (e) e.textContent = S.sync?.text ?? '';
  const p = $('#dbPruefung');
  if (p) p.textContent = S.dbPruefung ?? '';
}
/** Liest die Dropbox-Datei nur zum Ansehen und vergleicht sie mit diesem Gerät. Ändert nichts. */
async function dropboxPruefen() {
  if (!S.config.dropbox || S.pruefLaeuft) return;
  S.pruefLaeuft = true; S.dbPruefung = 'Dropbox wird geprüft …'; syncStatusZeigen();
  try {
    if (navigator.onLine === false) throw new Error('Kein Internet.');
    const fern = await dbHolen(await dbZugriff());
    if (!fern) { S.dbPruefung = 'In Dropbox liegt noch keine Datei. Tippe „Jetzt abgleichen“, um sie anzulegen.'; return; }
    let d;
    try { d = sicherungPruefen(JSON.parse(fern.text)); } catch { throw new Error('Die Datei in Dropbox ist beschädigt.'); }
    const zeit = fern.meta.server_modified ? new Date(fern.meta.server_modified) : null;
    const kb = fern.meta.size ?? fern.text.length;
    const zeilen = [`In Dropbox: ${d.fluege.length} Flüge, ${d.modelle.length} Modelle, ${d.pilots.length} Piloten`,
      `Datei: ${kb >= 1048576 ? (kb / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(kb / 1024)) + ' KB'}${zeit ? `, zuletzt geändert ${datumText(tagText(zeit))} ${uhrText(zeit)} Uhr` : ''}`,
      `Dieses Gerät: ${S.fluege.length} Flüge, ${S.modelle.length} Modelle, ${S.pilots.length} Piloten`];
    const unterschiede = [];
    for (const [n, titel] of [['fluege', 'Flüge'], ['modelle', 'Modelle'], ['pilots', 'Piloten']]) {
      const dort = new Map(d[n].map(x => [x.id, x])), hier = new Map(S[n].map(x => [x.id, x]));
      const nurHier = [...hier.keys()].filter(id => !dort.has(id)).length, nurDort = [...dort.keys()].filter(id => !hier.has(id)).length;
      const anders = [...hier.keys()].filter(id => dort.has(id) && inhalt(hier.get(id)) !== inhalt(dort.get(id))).length;
      const teile = [nurHier && `${nurHier} nur hier`, nurDort && `${nurDort} nur in Dropbox`, anders && `${anders} verschieden`].filter(Boolean);
      if (teile.length) unterschiede.push(`${titel}: ${teile.join(', ')}`);
    }
    zeilen.push(unterschiede.length ? `⚠️ Unterschiede:\n${unterschiede.join('\n')}\nTippe „Jetzt abgleichen“, um beides zusammenzuführen.` : '✅ Dieses Gerät und Dropbox haben genau dieselben Daten.');
    S.dbPruefung = zeilen.join('\n');
  } catch (e) {
    S.dbPruefung = `Prüfung nicht möglich: ${e instanceof TypeError ? 'keine Verbindung zu Dropbox (Internet?)' : e.message || 'Fehler'}`;
  } finally { S.pruefLaeuft = false; syncStatusZeigen(); }
}
async function dropboxAbgleich() {
  if (!S.config.dropbox || S.syncLaeuft) return;
  S.syncLaeuft = true;
  S.sync = { text: 'Abgleich läuft …' }; syncStatusZeigen();
  try {
    if (navigator.onLine === false) throw new Error('Kein Internet.');
    const token = await dbZugriff();
    let geaendert = false, fertig = false;
    for (let versuch = 0; versuch < 4 && !fertig; versuch++) {
      const fern = await dbHolen(token);
      const stand = { pilots: S.pilots, modelle: S.modelle, fluege: S.fluege, config: S.config };
      let d = stand;
      if (fern) {
        let fremd;
        try { fremd = sicherungPruefen(JSON.parse(fern.text)); } catch { throw new Error('Die Datei in Dropbox ist beschädigt.'); }
        d = zusammenfuehren(stand, fremd).daten;
      }
      if (kanon(d) !== kanon(stand)) { await allesSchreiben(d); geaendert = true; }
      const teilen = { app: 'FlugDatenErfassung', version: 1, erstellt: new Date().toISOString(), pilots: S.pilots, modelle: S.modelle, fluege: S.fluege,
        config: { geloescht: S.config.geloescht || {}, alias: S.config.alias || {} } };
      const gleich = fern && (() => { try { return kanon(sicherungPruefen(JSON.parse(fern.text))) === kanon(teilen); } catch { return false; } })();
      fertig = gleich || await dbSenden(token, JSON.stringify(teilen), fern?.rev);
    }
    if (!fertig) throw new Error('Dropbox war ständig in Bewegung. Bitte später erneut versuchen.');
    S.sync = { text: `Zuletzt abgeglichen: ${uhrText(new Date())} Uhr`, ok: true };
    if (geaendert && !$('.blatt') && !$('.frage') && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) render();
  } catch (e) {
    S.sync = { text: `Abgleich nicht möglich: ${e instanceof TypeError ? 'keine Verbindung zu Dropbox (Internet?)' : e.message || 'Fehler'}`, fehler: true, anmeldung: !!e.anmeldung };
  } finally {
    S.syncLaeuft = false; syncStatusZeigen();
  }
}
function syncPlanen() {
  if (!S.config.dropbox) return;
  clearTimeout(S.syncTimer);
  S.syncTimer = setTimeout(dropboxAbgleich, 3000);
}
async function dropboxVerbinden() {
  const key = ($('#dbKey')?.value || S.config.dropboxWartend?.key || '').trim();
  if (!/^[a-z0-9]{8,30}$/i.test(key)) return frage('Bitte den „App key“ aus der Dropbox-App eingeben (nur Buchstaben und Zahlen).', 'OK', false);
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const url = 'https://www.dropbox.com/oauth2/authorize?' + new URLSearchParams({ client_id: key, response_type: 'code', code_challenge: challenge,
    code_challenge_method: 'S256', token_access_type: 'offline' });
  // Kein automatisches Öffnen (Safari blockiert das): Die Seite öffnet sich über einen Link, den man selbst antippt.
  await configSpeichern({ dropboxWartend: { key, verifier, url } });
  render();
}
async function dropboxCode() {
  const w = S.config.dropboxWartend, code = ($('#dbCode')?.value || '').trim();
  if (!w) return;
  if (!code) return frage('Bitte den Code einfügen, den Dropbox Dir anzeigt.', 'OK', false);
  try {
    const j = await dbToken({ code, grant_type: 'authorization_code', code_verifier: w.verifier, client_id: w.key });
    if (!j.refresh_token) throw new Error('Dropbox hat keine dauerhafte Verbindung erlaubt.');
    const { dropboxWartend, ...rest } = S.config;
    const neu = { ...rest, dropbox: { key: w.key, refresh: j.refresh_token, access: j.access_token, ablauf: Date.now() + (j.expires_in - 120) * 1000 } };
    await transaktion(['config'], t => t.objectStore('config').put(neu));
    S.config = neu; render();
    meldung('Mit Dropbox verbunden.');
    dropboxAbgleich();
  } catch (e) { await frage(e.message || 'Verbinden fehlgeschlagen.', 'OK', false); }
}
async function dropboxTrennen() {
  if (!await frage('Verbindung zu Dropbox trennen? Die Daten bleiben auf diesem Gerät und in Dropbox.', 'Trennen')) return;
  const { dropbox, dropboxWartend, ...rest } = S.config;
  await transaktion(['config'], t => t.objectStore('config').put(rest));
  S.config = rest; S.sync = null; render();
}
function dropboxKarte() {
  const d = S.config.dropbox, w = S.config.dropboxWartend;
  if (d) return `<h2>Dropbox-Abgleich</h2><div class="karte"><strong>✅ Mit Dropbox verbunden</strong>
    <p class="leise" style="margin:4px 0 10px" id="syncStatus">${esc(S.sync?.text ?? '')}</p>
    <p class="leise" style="margin:0 0 10px">Änderungen werden automatisch abgeglichen, beim Öffnen der App und kurz nach jeder Eingabe.</p>
    <div class="knopfreihe"><button type="button" class="knopf" data-akt="dbjetzt">Jetzt abgleichen</button><button type="button" class="knopf zweit" data-akt="dbpruefen">Dropbox prüfen</button></div>
    <p class="leise" id="dbPruefung" style="white-space:pre-line;margin:10px 0 0">${esc(S.dbPruefung ?? '')}</p>
    <button type="button" class="knopf gefahr breit" data-akt="dbtrennen">Trennen</button></div>`;
  return `<h2>Dropbox-Abgleich</h2><div class="karte"><p style="margin-top:0">Gleicht iPhone und MacBook automatisch über Dein Dropbox-Konto ab. Einrichtung siehe Anleitung („Dropbox-Abgleich“).</p>
    <label>App key aus der Dropbox-App<input id="dbKey" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(w?.key ?? '')}"></label>
    <button type="button" class="knopf ${w ? 'zweit ' : ''}breit" data-akt="dbverbinden" style="margin-top:0">${w ? 'Von vorn beginnen (neuer Code)' : '1. Weiter zu Dropbox'}</button>
    ${w?.url ? `<a class="knopf breit" id="dbLink" href="${esc(w.url)}" target="_blank" rel="noopener" style="display:block;text-align:center;text-decoration:none;margin-top:12px">2. Dropbox öffnen und „Zulassen“ tippen</a>
    <p class="leise" style="margin:6px 0 0">Dropbox zeigt danach einen Code an. Kopiere ihn und komm hierher zurück.</p>
    <label style="margin-top:12px">3. Code von Dropbox hier einfügen<input id="dbCode" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
    <button type="button" class="knopf breit" data-akt="dbcode" style="margin-top:0">4. Verbindung abschließen</button>` : ''}</div>`;
}

/* ---------- Start ---------- */
document.addEventListener('click', e => {
  const k = e.target.closest('#tabs button, header button, #inhalt button, #inhalt tr[data-flug]');
  if (!k) return;
  const d = k.dataset;
  if (d.tab) { S.tab = d.tab; render(); scrollTo(0, 0); windLaden(); }
  else if (d.flug) flugFormular(d.flug);
  else if (d.modell) modellDetail(d.modell);
  else if (d.pilot) pilotFormular(d.pilot);
  else if (d.zeitraum) { S.zeitraum = d.zeitraum; render(); }
  else if (d.akt) ({
    neuerflug: () => flugFormular(), neuesmodell: () => modellFormular(), neuerpilot: () => pilotFormular(),
    gps: gpsOrt, ortsuche: ortSuche, ortname: ortUmbenennen, windneu: () => windLaden(true), csv: csvExport, pjahre: pilotJahre, sichern: sicherungExportieren,
    dbverbinden: dropboxVerbinden, dbcode: dropboxCode, dbjetzt: dropboxAbgleich, dbpruefen: dropboxPruefen, dbtrennen: dropboxTrennen, platzsetzen: platzSetzen, platzkarte: platzAufKarte, platzradius: platzRadius, platzweg: platzEntfernen, drucken: drucken, timerstart: timerStarten, timerstop: timerStoppen, timerweg: timerVerwerfen,
    mehrzeigen: () => { S.anzahl += SEITE; $('#tabelle').innerHTML = tabelleHtml(); }
  })[d.akt]?.();
});
document.addEventListener('change', e => {
  if (e.target.id === 'uPilot') { S.uPilot = e.target.value; render(); }
  else if (e.target.id === 'aktiverPilot') {
    S.anzahl = SEITE;
    if (e.target.value === 'neu') { render(); pilotFormular(null, neu => configSpeichern({ aktiverPilot: neu })); }
    else configSpeichern({ aktiverPilot: e.target.value }).then(render);
  }
  else if (e.target.id === 'aktivesModell') configSpeichern({ aktivesModell: e.target.value }).then(render);
  else if (e.target.classList.contains('akkuwahl-box')) {
    const id = aktivesModell()?.id;
    if (id) configSpeichern({ akkuWahl: { ...S.config.akkuWahl, [id]: [...document.querySelectorAll('.akkuwahl-box:checked')].map(x => x.value) } });
  }
  else if (e.target.id === 'jahr') { S.jahr = e.target.value; S.anzahl = SEITE; render(); }
  else if (e.target.id === 'windModell') { S.windModell = e.target.value; render(); }
  else if (e.target.id === 'einlesen' && e.target.files[0]) { sicherungEinlesen(e.target.files[0]); e.target.value = ''; }
  else if (e.target.id === 'telemetrie' && e.target.files.length) { telemetrieLaden(e.target.files); e.target.value = ''; }
  else if (e.target.id === 'fbd' && e.target.files[0]) { fbdImport(e.target.files[0]); e.target.value = ''; }
  else if (e.target.id === 'mischen' && e.target.files[0]) { sicherungMischen(e.target.files[0]); e.target.value = ''; }
});

document.addEventListener('input', e => {
  if (e.target.id !== 'suche') return;
  S.suche = e.target.value; S.anzahl = SEITE;
  $('#tabelle').innerHTML = tabelleHtml();   // nur die Tabelle, damit das Suchfeld den Fokus behält
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.matches?.('tr[data-flug]')) flugFormular(e.target.dataset.flug);
});

function regelmaessig() {
  if (document.visibilityState !== 'visible') return;
  windLaden();
  // Anzeige erneuern (veraltete Winddaten, Tageswechsel), aber keine offene Auswahlliste stören.
  dropboxAbgleich();
  if (!$('.blatt') && !['SELECT', 'INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) render();
}

(async function start() {
  try {
    db = await dbOeffnen();
    await datenLaden();
  } catch (e) {
    $('#inhalt').innerHTML = '<div class="fehler">Der Datenspeicher kann nicht geöffnet werden. Bitte nicht im privaten Modus verwenden.</div>';
    return;
  }
  navigator.storage?.persist?.();
  render();
  windLaden(true);
  dropboxAbgleich();
  document.addEventListener('visibilitychange', regelmaessig);
  setInterval(regelmaessig, 5 * 60 * 1000);
  setInterval(timerAnzeigen, 500);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
