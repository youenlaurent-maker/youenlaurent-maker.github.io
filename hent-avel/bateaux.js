// Choix du bateau : recherche dans la liste, fiche, et saisie de sa propre polaire.
// Une polaire = { nom, twa: [angles], tws: [vents], v: [[vitesses à twa[0]], ...] }
import { telecharger } from "./donnees.js?v=4";

const $ = (id) => document.getElementById(id);
const nombre = (x, n = 0) => x.toLocaleString("fr-FR", { minimumFractionDigits: n, maximumFractionDigits: n });
const MEMOIRE = "hent-avel-bateau";             // le choix est gardé dans le navigateur du visiteur

const DEFAUT = {
  nom: "Bateau par défaut", info: "Polaire inventée pour le projet, proche d'un croiseur rapide d'une dizaine de mètres.",
  twa: [0, 30, 40, 60, 90, 120, 150, 180], tws: [0, 6, 12, 20, 30],
  v: [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 3.8, 6, 6.8, 6.6], [0, 4.8, 7.2, 8.2, 8], [0, 5.2, 7.8, 9, 9.2],
    [0, 4.9, 7.6, 9.4, 10], [0, 3.9, 6.5, 8.6, 9.6], [0, 3.2, 5.5, 7.6, 8.8]],
};

let liste = null;            // les bateaux, chargés à la première ouverture
let choisi = DEFAUT;
let affiche = null;          // celui dont la fiche est ouverte
let prevenir = () => {};     // à appeler quand le choix change

// ---------------------------------------------------------------- Lecture d'une polaire
// Place de x dans une liste croissante : [indice, part], pour interpoler
function place(x, axe) {
  if (x <= axe[0]) return [0, 0];
  const i = axe.findIndex((a) => a >= x);
  if (i < 0) return [axe.length - 2, 1];
  return [i - 1, (x - axe[i - 1]) / (axe[i] - axe[i - 1])];
}
export function vitesse(p, twa, tws) {
  const [i, a] = place(twa, p.twa), [k, b] = place(tws, p.tws);
  const bas = twa < p.twa[0] ? twa / p.twa[0] : 1;         // sous le premier angle : on descend vers 0
  const leger = tws < p.tws[0] ? tws / p.tws[0] : 1;
  const v = (1 - a) * ((1 - b) * p.v[i][k] + b * p.v[i][k + 1]) + a * ((1 - b) * p.v[i + 1][k] + b * p.v[i + 1][k + 1]);
  return v * bas * leger;
}

// Meilleur angle pour gagner contre le vent (sens = 1) ou descendre sous le vent (sens = -1)
function meilleurAngle(p, tws, sens) {
  let mieux = { vmg: 0 };
  for (let twa = sens > 0 ? 20 : 90; twa <= (sens > 0 ? 90 : 180); twa++) {
    const v = vitesse(p, twa, tws), vmg = sens * v * Math.cos(twa * Math.PI / 180);
    if (vmg > mieux.vmg) mieux = { twa, v, vmg };
  }
  return mieux;
}

// Texte -> polaire. 1re ligne : les vents ; puis une ligne par angle. Erreur claire si ça ne va pas.
export function lirePolaire(texte, nom) {
  const lignes = texte.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("!"));
  if (lignes.length < 4) throw new Error("Il faut au moins une ligne de vents et trois lignes d'angles.");
  const separateur = [";", "\t", ","].find((s) => lignes[0].includes(s)) ?? /\s+/;
  const valeur = (c) => {
    const x = Number(separateur === "," ? c : c.replace(",", "."));
    if (c.trim() === "" || !Number.isFinite(x)) throw new Error(`« ${c.slice(0, 20)} » n'est pas un nombre.`);
    return x;
  };
  const cases = lignes.map((l) => l.replace(/[;,\t]+$/, "").split(separateur));
  const tws = cases[0].slice(1).map(valeur);
  const twa = [], v = [];
  for (const ligne of cases.slice(1)) {
    if (ligne.length !== tws.length + 1) throw new Error(`La ligne « ${ligne[0]} » a ${ligne.length - 1} vitesses au lieu de ${tws.length}.`);
    twa.push(valeur(ligne[0]));
    v.push(ligne.slice(1).map(valeur));
  }
  const croissant = (t) => t.every((x, i) => !i || x > t[i - 1]);
  if (tws.length < 2) throw new Error("Il faut au moins deux forces de vent.");
  if (!croissant(tws) || tws[0] < 0 || tws.at(-1) > 100) throw new Error("Les vents doivent être en ordre croissant, entre 0 et 100 nœuds.");
  if (!croissant(twa) || twa[0] < 0 || twa.at(-1) > 180) throw new Error("Les angles doivent être en ordre croissant, entre 0 et 180°.");
  if (v.flat().some((x) => x < 0 || x > 60)) throw new Error("Les vitesses doivent être entre 0 et 60 nœuds.");
  if (Math.max(...v.flat()) < 1) throw new Error("Toutes les vitesses sont presque nulles.");
  return { nom: nom.trim() || "Mon bateau", info: "Polaire que tu as saisie. Elle reste dans ton navigateur.", twa, tws, v };
}

// ---------------------------------------------------------------- Recherche
const simple = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const mots = (s) => simple(s).match(/[a-z]+|\d+/g) ?? [];

function chercher(demande) {
  const voulus = mots(demande);
  if (!voulus.length) return liste;
  // Chaque mot demandé doit commencer un mot du nom. Les noms où tout correspond exactement passent devant.
  return liste.map((b) => {
    let score = 0;
    for (const m of voulus) {
      if (b.mots.includes(m)) score += 2;
      else if (b.mots.some((x) => x.startsWith(m))) score += 1;
      else return null;
    }
    return { b, score: score - b.mots.length / 100 };
  }).filter(Boolean).sort((x, y) => y.score - x.score).map((x) => x.b);
}

// Bateaux dont les vitesses ressemblent le plus à celles de p
function semblables(p) {
  const essais = [8, 14, 20].flatMap((tws) => [45, 60, 90, 120, 150].map((twa) => [twa, tws]));
  const profil = (b) => (b.profil ??= essais.map(([twa, tws]) => vitesse(b, twa, tws)));
  const ecart = (b) => profil(b).reduce((s, v, i) => s + (v - profil(p)[i]) ** 2, 0);
  return liste.filter((b) => b.nom !== p.nom).map((b) => [ecart(b), b]).sort((x, y) => x[0] - y[0]).slice(0, 3).map((x) => x[1]);
}

// ---------------------------------------------------------------- Affichage
function element(type, texte, classe) {          // textContent : un nom de bateau ne peut pas contenir de code
  const e = document.createElement(type);
  if (texte != null) e.textContent = texte;
  if (classe) e.className = classe;
  return e;
}
function lien(texte, adresse) {
  const a = element("a", texte);
  a.href = adresse; a.target = "_blank"; a.rel = "noopener";
  return a;
}

function montrerListe() {
  const trouves = chercher($("recherche").value);
  $("trouves").replaceChildren(...trouves.slice(0, 60).map((b) => {
    const bouton = element("button", b.nom);
    bouton.type = "button";
    bouton.setAttribute("aria-pressed", b === affiche);
    bouton.onclick = () => { montrerFiche(b); montrerListe(); voirFiche(); };
    const ligne = element("li");
    ligne.append(bouton);
    return ligne;
  }));
  $("compte").textContent = !trouves.length
    ? "Aucun modèle trouvé. Essaie un nom plus court, ou saisis ta propre polaire ci-dessous."
    : trouves.length > 60 ? `${trouves.length} modèles, les 60 premiers sont affichés.` : `${trouves.length} modèle${trouves.length > 1 ? "s" : ""}`;
}

const VENTS = [[8, "#7fb0cf"], [12, "#3d84b3"], [16, "#1f5f96"], [20, "#10263b"]];      // du plus léger au plus fort
function dessinerPolaire(p) {
  const max = Math.max(4, ...VENTS.flatMap(([tws]) => [...Array(37)].map((_, i) => vitesse(p, i * 5, tws))));
  const pas = max > 20 ? 10 : max > 10 ? 4 : 2;
  const R = 100, r = (v) => v / max * R;
  const xy = (v, twa) => [r(v) * Math.sin(twa * Math.PI / 180), -r(v) * Math.cos(twa * Math.PI / 180)].map((x) => x.toFixed(1)).join(" ");
  let s = "";
  for (let v = pas; v <= max; v += pas) {
    s += `<path d="M0 ${-r(v)}A${r(v)} ${r(v)} 0 0 1 0 ${r(v)}" class="grille"/><text x="-4" y="${-r(v) + 3}" text-anchor="end">${v}</text>`;
  }
  for (const a of [45, 90, 135]) s += `<path d="M0 0L${xy(max, a)}" class="grille"/><text x="${1.06 * R * Math.sin(a * Math.PI / 180)}" y="${-1.06 * R * Math.cos(a * Math.PI / 180) + 3}">${a}°</text>`;
  for (const [tws, couleur] of VENTS) {
    s += `<path d="M${[...Array(91)].map((_, i) => xy(vitesse(p, i * 2, tws), i * 2)).join("L")}" fill="none" stroke="${couleur}" stroke-width="2"/>`;
  }
  return `<svg viewBox="-24 -108 156 216" role="img" aria-label="Diagramme polaire : vitesse selon l'angle au vent">${s}</svg>
    <p class="vents">${VENTS.map(([t, c]) => `<span><i style="background:${c}"></i>${t} nd</span>`).join("")}</p>`;
}

function montrerFiche(b) {
  affiche = b;
  const boite = $("fiche");
  boite.replaceChildren(element("h3", b.nom));
  if (b.photo) {
    const figure = element("figure"), image = element("img"), credit = element("figcaption", "Photo : ");
    image.src = b.photo.url; image.alt = `Photo : ${b.nom}`;
    image.onerror = () => figure.remove();
    credit.append(lien(`${b.photo.auteur || "auteur inconnu"}, ${b.photo.licence}`, b.photo.page));
    figure.append(image, credit);
    boite.append(figure);
  }
  if (b.info) boite.append(element("p", b.info, "aide"));

  const pres = meilleurAngle(b, 12, 1), portant = meilleurAngle(b, 12, -1);
  const max = Math.max(...[...Array(37)].map((_, i) => vitesse(b, i * 5, 20)));
  const f = b.fiche ?? {};
  const lignes = [
    ["Longueur", f.longueur && `${nombre(f.longueur, 2)} m`], ["Largeur", f.largeur && `${nombre(f.largeur, 2)} m`],
    ["Tirant d'eau", f.tirant && `${nombre(f.tirant, 2)} m`], ["Poids", f.poids && `${nombre(f.poids / 1000, 1)} t`],
    ["Voilure au près", f.voilure && `${nombre(f.voilure)} m²`], ["Année", f.annee], ["Architecte", f.architecte],
    ["Au près, par 12 nd de vent", pres.vmg && `${nombre(pres.v, 1)} nd à ${pres.twa}° du vent`],
    ["Au portant, par 12 nd de vent", portant.vmg && `${nombre(portant.v, 1)} nd à ${portant.twa}° du vent`],
    ["Vitesse maximale par 20 nd", `${nombre(max, 1)} nd`],
  ].filter(([, x]) => x);
  const tableau = element("dl", null, "caracteristiques");
  for (const [nom, x] of lignes) {
    const ligne = element("div");
    ligne.append(element("dt", nom), element("dd", String(x)));
    tableau.append(ligne);
  }
  boite.append(tableau);
  if (f.wiki) {
    const source = element("p", "Dimensions : ", "aide");
    source.append(lien("Wikipédia", f.wiki));
    boite.append(source);
  }
  const dessin = element("div", null, "polaire");
  dessin.innerHTML = dessinerPolaire(b);          // seulement des nombres calculés ici
  boite.append(element("h4", "Vitesse selon l'angle au vent, en nœuds"), dessin);

  const proches = element("p", "Vitesses proches : ", "proches");
  for (const autre of semblables(b)) {
    const bouton = element("button", autre.nom);
    bouton.type = "button";
    bouton.onclick = () => { montrerFiche(autre); montrerListe(); voirFiche(); };
    proches.append(bouton);
  }
  boite.append(proches);
  $("prendre").disabled = false;
  $("prendre").textContent = `Choisir ${b.nom}`;
}

// Remonte en haut de la fiche ; sur téléphone elle est sous la liste, il faut y descendre
function voirFiche() {
  $("fiche").scrollTop = 0;
  if (matchMedia("(max-width: 760px)").matches) $("fiche").scrollIntoView();
}

function retenir() {
  $("nom-bateau").textContent = choisi.nom;
  $("texte-pourcentage").textContent = `${$("pourcentage").value} %`;
  try {
    const perso = choisi !== DEFAUT && !choisi.source;
    localStorage.setItem(MEMOIRE, JSON.stringify({ nom: choisi.nom, pourcentage: $("pourcentage").value, perso: perso ? choisi : null }));
  } catch { /* navigation privée : tant pis, le choix ne sera pas gardé */ }
}

async function charger() {
  liste ??= (await (await telecharger(new URL("bateaux/bateaux.json?v=4", import.meta.url))).json())
    .map((b) => ({ ...b, mots: mots(b.nom) }));
}

// ---------------------------------------------------------------- Ce que la page utilise
export const bateau = () => ({
  polaire: choisi === DEFAUT ? null : { twa: choisi.twa, tws: choisi.tws, v: choisi.v },
  pourcentage: Number($("pourcentage").value),
});
export const parDefaut = () => choisi === DEFAUT && $("pourcentage").value === "100";

export async function preparerBateaux(quandChange) {
  prevenir = quandChange;
  const fenetre = $("fenetre-bateau");
  $("changer-bateau").onclick = async () => {
    fenetre.showModal();
    try {
      await charger();
      if (!affiche) montrerFiche(choisi);
      montrerListe();
      $("recherche").focus();
    } catch (erreur) {
      console.error(erreur);
      $("compte").textContent = "La liste des bateaux n'a pas pu être chargée. Ferme la fenêtre et réessaie.";
    }
  };
  $("fermer-bateau").onclick = () => fenetre.close();
  $("recherche").oninput = montrerListe;
  const choisir = (b) => { choisi = b; retenir(); fenetre.close(); prevenir(); };
  $("prendre").onclick = () => choisir(affiche);
  $("remettre").onclick = () => { affiche = DEFAUT; choisir(DEFAUT); };

  $("fichier-polaire").onchange = async () => {
    const fichier = $("fichier-polaire").files[0];
    if (!fichier) return;
    $("texte-polaire").value = await fichier.text();
    if (!$("nom-perso").value) $("nom-perso").value = fichier.name.replace(/\.\w+$/, "").replaceAll("_", " ");
  };
  $("lire-polaire").onclick = () => {
    try {
      montrerFiche(lirePolaire($("texte-polaire").value, $("nom-perso").value));
      montrerListe();
      $("erreur-polaire").textContent = "";
      voirFiche();
    } catch (erreur) {
      $("erreur-polaire").textContent = erreur.message;
    }
  };
  $("pourcentage").oninput = () => { $("texte-pourcentage").textContent = `${$("pourcentage").value} %`; };
  $("pourcentage").onchange = () => { retenir(); prevenir(); };

  // Choix de la visite précédente
  try {
    const avant = JSON.parse(localStorage.getItem(MEMOIRE));
    if (avant) {
      $("pourcentage").value = avant.pourcentage;
      if (avant.perso) choisi = avant.perso;
      else if (avant.nom !== DEFAUT.nom) { await charger(); choisi = liste.find((b) => b.nom === avant.nom) ?? DEFAUT; }
    }
  } catch (erreur) { console.error(erreur); }
  retenir();
}
