// Hent Avel : la page. Elle affiche la carte, le vent et la route.
// Le calcul lui-même est dans routeur_web.py, lancé par calcul.js.

import { lireInfos, lireExemple, chargerBloc, modulo } from "./donnees.js?v=7";
import { bateau, parDefaut, preparerBateaux } from "./bateaux.js?v=7";

const HEURE = 3600 * 1000;                      // une heure, en millisecondes

// Force du vent : [limite haute en nœuds, couleur, texte de la légende]
const FORCES = [
  [10, "#5b8fb0", "moins de 10 nd"],
  [20, "#1f5f96", "10 à 20 nd"],
  [30, "#6a3d9a", "20 à 30 nd"],
  [Infinity, "#a3123a", "plus de 30 nd"],
];

// Hauteur des vagues : [limite haute en mètres, couleur du fond, couleur du texte, légende]
const VAGUES = [
  [1, "#fff", "#10263b", "moins de 1 m"],
  [2, "#8fc3de", "#10263b", "1 à 2 m"],
  [4, "#2f6fa3", "#fff", "2 à 4 m"],
  [6, "#6a3d9a", "#fff", "4 à 6 m"],
  [Infinity, "#a3123a", "#fff", "plus de 6 m"],
];
const DEPARTS = { nombre: 13, ecart: 6 };       // « Quand partir ? » : toutes les 6 h pendant 3 jours

const $ = (id) => document.getElementById(id);  // raccourci pour attraper un élément de la page
const nombre = (x, n = 0) => x.toLocaleString("fr-FR", { minimumFractionDigits: n, maximumFractionDigits: n });
const dureeTexte = (h) => h < 72
  ? `${Math.floor(Math.round(h * 60) / 60)} h ${String(Math.round(h * 60) % 60).padStart(2, "0")}`
  : `${Math.floor(h / 24)} j ${Math.floor(h % 24)} h`;
const dateTexte = (ms) => new Date(ms).toLocaleString("fr-FR",
  { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

let infos = null;         // la prévision : date (run, en ms) et description des fichiers
const blocs = {};         // vent disponible pour les flèches : europe, apercu (monde), trajet
let route = null;         // la route affichée : { debut (ms), duree, points, ... }
let worker = null;        // le calcul, démarré seulement quand on en a besoin
let aPlacer = [];         // marqueurs qui attendent un clic sur la carte
let animation = null;
let afficher = "vent";    // ce que montre la carte : "vent" ou "vagues"
let essais = [];          // résultats de « Quand partir ? »

// ---------------------------------------------------------------- La carte
const carte = L.map("carte", { minZoom: 2 }).fitBounds([[47.6, -11], [52, -4]]);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(carte);
const coucheMeteo = L.layerGroup().addTo(carte);
const coucheRoute = L.layerGroup().addTo(carte);
const rendu = L.canvas();                       // dessine vite les milliers de points des isochrones

function marqueur(position, classe, titre) {
  const icone = L.divIcon({ className: "repere " + classe, iconSize: [22, 22] });
  return L.marker(position, { icon: icone, draggable: true, title: titre, zIndexOffset: 1000 })
    .addTo(carte).on("dragstart", demarrerCalcul).on("drag", ecrirePoints).on("dragend", changement);
}
const depart = marqueur([48.3, -5.0], "depart", "Départ");
const arrivee = marqueur([51.4, -9.6], "arrivee", "Arrivée");
ecrirePoints();

const legende = L.control({ position: "topright" });
legende.onAdd = () => {
  const boite = L.DomUtil.create("div", "legende");
  L.DomEvent.disableClickPropagation(boite);        // cliquer ici ne pose pas de point sur la carte
  return boite;
};
legende.addTo(carte);

function ecrireLegende() {
  const lignes = (liste) => liste.map((x) => `<i style="background:${x[1]}"></i>${x.at(-1)}`).join("<br>");
  const boite = legende.getContainer();
  boite.innerHTML = `<div class="choix">${["vent", "vagues"].map((nom) =>
    `<button type="button" aria-pressed="${nom === afficher}">${nom === "vent" ? "Vent" : "Vagues"}</button>`).join("")}</div>`
    + lignes(afficher === "vent" ? FORCES : VAGUES);
  boite.querySelectorAll("button").forEach((bouton, i) => {
    bouton.onclick = () => {
      afficher = ["vent", "vagues"][i];
      ecrireLegende();
      montrerMeteo(instantMeteo ?? undefined);
    };
  });
}

// ---------------------------------------------------------------- Les points et la date
function coordonnees(marque) {
  const { lat, lng } = marque.getLatLng().wrap();
  return [lat, lng];
}

function ecrirePoints() {
  for (const [marque, id] of [[depart, "texte-depart"], [arrivee, "texte-arrivee"]]) {
    const [lat, lon] = coordonnees(marque);          // longitude ramenée entre -180 et 180
    $(id).textContent = `${nombre(Math.abs(lat), 2)}° ${lat < 0 ? "S" : "N"}, ${nombre(Math.abs(lon), 2)}° ${lon < 0 ? "O" : "E"}`;
  }
}

function dire(texte, erreur = false) {
  $("message").textContent = texte;
  $("message").classList.toggle("erreur", erreur);
}

function aider() {
  $("carte").classList.toggle("pose", aPlacer.length > 0);
  $("aide").textContent = aPlacer.length === 2 ? "Clique sur la carte pour poser le départ."
    : aPlacer.length === 1 ? "Clique maintenant pour poser l'arrivée."
      : "Tu peux aussi déplacer les deux marqueurs sur la carte.";
}

// Un point ou la date a changé : l'ancienne route n'est plus valable
function changement() {
  effacerRoute();
  effacerEssais();
  dire("");
  montrerMeteo();
}

$("placer").addEventListener("click", () => {
  aPlacer = [depart, arrivee];
  demarrerCalcul();
  changement();
  aider();
});

carte.on("click", (evenement) => {
  if (!aPlacer.length) return;
  aPlacer.shift().setLatLng(evenement.latlng);
  ecrirePoints();
  aider();
});

for (const id of ["date", "vent-max", "vagues-max"]) {
  $(id).addEventListener("change", () => { demarrerCalcul(); changement(); });
}

// Le champ date travaille en heure locale, au format « 2026-12-31T16:00 »
function pourChamp(ms) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
const dateChoisie = () => new Date($("date").value).getTime();

// ---------------------------------------------------------------- Le vent et les vagues
// Quelles données dessiner ? Les plus précises qui couvrent le centre de la carte, sauf vu de loin.
function choisirBloc() {
  const centre = carte.getCenter();
  const couvre = (b) => b && centre.lat < b.nord && centre.lat > b.nord - b.nb_lat * b.pas
    && modulo(centre.lng - b.ouest, 360) < b.nb_lon * b.pas;
  if (carte.getZoom() >= 4 && couvre(blocs.trajet)) return blocs.trajet;
  if (carte.getZoom() >= 5 && couvre(blocs.europe)) return blocs.europe;
  return blocs.apercu;
}

// Flèches de vent ou hauteurs de vagues à l'instant donné, seulement dans la partie visible de la carte
let instantMeteo = null;
ecrireLegende();
function montrerMeteo(instant = dateChoisie()) {
  instantMeteo = instant;
  coucheMeteo.clearLayers();
  const bloc = infos && choisirBloc();
  if (!bloc) return;
  const t = (instant - infos.run) / HEURE;
  const h = bloc.heures;
  if (!(t >= 0 && t <= h.at(-1))) return;
  const k = Math.min(h.findLastIndex((x) => x <= t), h.length - 2);
  const w = (t - h[k]) / (h[k + 1] - h[k]);
  const taille = bloc.nb_lat * bloc.nb_lon;                          // points par carte
  const debut = h.length * taille;                                   // longueur des cartes d'une variable
  const degres = [20, 10, 5, 2.5, 1, 0.5, 0.25][Math.min(Math.max(carte.getZoom() - 2, 0), 6)];   // écart entre flèches
  const saut = Math.max(1, Math.round(degres / bloc.pas));
  const visible = carte.getBounds();
  for (let i = 0; i < bloc.nb_lat; i += saut) {
    const lat = bloc.nord - i * bloc.pas;
    if (lat > visible.getNorth() || lat < visible.getSouth() || lat > 85) continue;
    for (let j = 0; j < bloc.nb_lon; j += saut) {
      // La carte peut montrer la Terre plusieurs fois côte à côte : on prend la copie la plus à l'ouest visible
      const lon = visible.getWest() + modulo(bloc.ouest + j * bloc.pas - visible.getWest(), 360);
      if (lon > visible.getEast()) continue;
      const a = k * taille + i * bloc.nb_lon + j;
      // Variable n (0 = u, 1 = v, 2 = vagues) au point a, entre les deux heures les plus proches
      const lire = (n) => ((1 - w) * bloc.valeurs[n * debut + a] + w * bloc.valeurs[n * debut + a + taille]) / 10;
      const hauteur = lire(2);
      if (hauteur < 0) continue;                                     // point à terre : on ne dessine rien
      if (afficher === "vagues") {
        if (hauteur < 0.05) continue;                                // pas de donnée
        const [, fond, encre] = VAGUES.find(([limite]) => hauteur < limite);
        L.marker([lat, lon], {
          interactive: false, keyboard: false,
          icon: L.divIcon({
            className: "vague", iconSize: [30, 20],
            html: `<span style="background:${fond};color:${encre}">${nombre(hauteur, 1)}</span>`,
          }),
        }).addTo(coucheMeteo);
        continue;
      }
      const u = lire(0), v = lire(1);
      const force = Math.hypot(u, v) * 1.943844;
      const couleur = FORCES.find(([limite]) => force < limite)[1];
      const angle = Math.atan2(u, v) * 180 / Math.PI;                // direction où VA l'air
      L.marker([lat, lon], {
        interactive: false, keyboard: false,
        icon: L.divIcon({
          className: "fleche", iconSize: [24, 24],
          html: `<svg viewBox="0 0 24 24" width="24" height="24" style="transform:rotate(${angle}deg)">
                 <path d="M12 22V3M7 9l5-6 5 6" fill="none" stroke="${couleur}" stroke-width="2.4"/></svg>`,
        }),
      }).addTo(coucheMeteo);
    }
  }
}
carte.on("moveend", () => montrerMeteo(instantMeteo ?? undefined));   // carte déplacée ou zoomée

// ---------------------------------------------------------------- La route
function effacerRoute() {
  arreterAnimation();
  route = null;
  coucheRoute.clearLayers();
  $("resultat").hidden = true;
  $("temps").hidden = true;
  carte.invalidateSize();
}

function montrerRoute(resultat) {
  effacerRoute();
  route = { ...resultat, debut: infos.run + resultat.t_dep * HEURE };
  // Si la carte montre une autre copie de la Terre, on dessine la route du côté où est le marqueur de départ
  const tour = Math.round((depart.getLatLng().lng - route.points[0].lon) / 360) * 360;
  for (const p of route.points) p.lon += tour;
  for (const isochrone of route.isochrones) for (const p of isochrone) p[1] += tour;
  const fin = route.points.at(-1);
  arrivee.setLatLng([fin.lat, fin.lon]);
  for (const isochrone of route.isochrones) {
    for (const point of isochrone) {
      L.circleMarker(point, { renderer: rendu, radius: 1.3, stroke: false, fillColor: "#10263b", fillOpacity: 0.45, interactive: false })
        .addTo(coucheRoute);
    }
  }
  const trace = route.points.map((p) => [p.lat, p.lon]);
  L.polyline(trace, { color: "#fff", weight: 7, opacity: 0.9, interactive: false }).addTo(coucheRoute);
  L.polyline(trace, { color: "#c2255c", weight: 3.5, interactive: false }).addTo(coucheRoute);
  route.bateau = L.marker(trace[0], {
    interactive: false, keyboard: false, zIndexOffset: 2000,
    icon: L.divIcon({
      className: "voilier", iconSize: [30, 30],
      html: `<svg viewBox="0 0 30 30" width="30" height="30"><path d="M15 2C21 9 22 18 20 27H10C8 18 9 9 15 2Z"
             fill="#c2255c" stroke="#fff" stroke-width="2"/></svg>`,
    }),
  }).addTo(coucheRoute);

  $("duree").textContent = dureeTexte(route.duree);
  $("distance").textContent = `${nombre(route.distance)} milles`;
  $("heure-arrivee").textContent = dateTexte(route.debut + route.duree * HEURE);
  $("plus-fort-vent").textContent = `${nombre(route.vent_max)} nd`;
  $("plus-hautes-vagues").textContent = `${nombre(route.vagues_max, 1)} m`;
  $("fiabilite").textContent = route.t_dep + route.duree > 7 * 24
    ? "Une partie de cette route dépasse 7 jours de prévision : au-delà, la météo annoncée est peu fiable." : "";
  $("resultat").hidden = false;
  $("temps").hidden = false;
  $("curseur").max = Math.ceil(route.duree * 4) / 4;
  $("curseur").value = 0;
  carte.invalidateSize();
  carte.fitBounds(L.latLngBounds(trace), { padding: [40, 40] });
  avancer();
}

// Place le bateau à l'heure du curseur
function avancer() {
  const h = Math.min(Number($("curseur").value), route.duree);
  const p = route.points;
  let k = p.findIndex((point) => point.h > h) - 1;                   // tronçon en cours
  if (k < 0) k = p.length - 2;
  const w = (h - p[k].h) / (p[k + 1].h - p[k].h || 1);
  route.bateau.setLatLng([p[k].lat + w * (p[k + 1].lat - p[k].lat), p[k].lon + w * (p[k + 1].lon - p[k].lon)]);
  route.bateau.getElement().firstChild.style.transform = `rotate(${p[k].cap}deg)`;
  const q = p[Math.round(w) + k];                                    // vent au point le plus proche
  $("instant").textContent = dateTexte(route.debut + h * HEURE);
  $("vent").textContent = `${nombre(q.vent_force)} nd du ${q.vent_dir}°`;
  $("vagues").textContent = q.vagues ? `${nombre(q.vagues, 1)} m` : "pas de donnée";
  $("bateau").textContent = p[k].vitesse ? `${nombre(p[k].vitesse, 1)} nd au ${p[k].cap}°` : "attend sur place";
  montrerMeteo(route.debut + h * HEURE);
}
$("curseur").addEventListener("input", () => { arreterAnimation(); avancer(); });

function arreterAnimation() {
  clearInterval(animation);
  animation = null;
  $("lecture").textContent = "▶";
  $("lecture").setAttribute("aria-label", "Lancer l'animation");
}
$("lecture").addEventListener("click", () => {
  if (animation) return arreterAnimation();
  const curseur = $("curseur");
  if (Number(curseur.value) >= Number(curseur.max)) curseur.value = 0;
  $("lecture").textContent = "❚❚";
  $("lecture").setAttribute("aria-label", "Mettre en pause");
  const pas = Math.max(0.25, Math.round(route.duree / 200 * 4) / 4);   // une vingtaine de secondes en tout
  animation = setInterval(() => {
    curseur.value = Number(curseur.value) + pas;
    avancer();
    if (Number(curseur.value) >= Number(curseur.max)) arreterAnimation();
  }, 100);
});

// ---------------------------------------------------------------- Le calcul
// Python pèse une vingtaine de Mo : on ne le charge que si le visiteur s'en sert.
function demarrerCalcul() {
  if (worker || !infos) return;
  worker = new Worker("calcul.js?v=7", { type: "module" });
  worker.onmessage = ({ data }) => {
    if (data.message) return dire(data.message);
    if (data.essai) return ajouterEssai(data.essai);
    occupe(false);
    if (data.fini) {
      dire("");
      blocs.trajet = data.bloc;
      return finirEssais();
    }
    if (data.resultat.erreur) return dire(data.resultat.erreur, true);
    dire("");
    blocs.trajet = data.bloc;
    montrerRoute(data.resultat);
  };
  worker.onerror = () => {
    occupe(false);
    worker = null;
    dire("Le calcul n'a pas pu démarrer. Vérifie ta connexion, puis réessaie.", true);
  };
}

// Pendant le calcul, on bloque les réglages pour que la route corresponde à ce qui est affiché
function occupe(oui) {
  for (const id of ["calculer", "comparer", "placer", "date", "vent-max", "vagues-max", "changer-bateau", "pourcentage"]) {
    $(id).disabled = oui;
  }
  for (const bouton of $("essais").querySelectorAll("button")) bouton.disabled = oui;
  if (!oui) $("arreter").hidden = true;
  for (const marque of [depart, arrivee]) marque.dragging[oui ? "disable" : "enable"]();
}

// Envoie une demande au calcul. preparer reçoit l'heure de départ choisie (en heures depuis le début de la
// prévision) et renvoie { t_dep } pour une route, ou { departs } pour une comparaison.
function demander(preparer) {
  const instant = dateChoisie();
  if (!(instant >= infos.run && instant < infos.fin)) {
    return dire(`Choisis une date entre le ${dateTexte(infos.run)} et le ${dateTexte(infos.fin)}.`, true);
  }
  aPlacer = [];
  aider();
  effacerRoute();
  montrerMeteo();
  demarrerCalcul();
  occupe(true);
  dire("Préparation du calcul… La première fois, cela peut prendre une vingtaine de secondes.");
  const [lat1, lon1] = coordonnees(depart);
  let [lat2, lon2] = coordonnees(arrivee);
  lon2 += Math.round((lon1 - lon2) / 360) * 360;      // par le côté le plus court, quitte à passer les 180°
  worker.postMessage({
    infos, depart: [lat1, lon1], arrivee: [lat2, lon2], ...bateau(),
    vent_max: Number($("vent-max").value), vagues_max: Number($("vagues-max").value),
    ...preparer((instant - infos.run) / HEURE),
  });
}

$("formulaire").addEventListener("submit", (evenement) => {
  evenement.preventDefault();
  demander((t_dep) => { effacerEssais(); return { t_dep }; });
});

// ---------------------------------------------------------------- Quand partir ?
function effacerEssais() {
  essais = [];
  $("quand").hidden = true;
}

$("comparer").addEventListener("click", () => demander((premier) => {
  effacerEssais();
  montrerEssais();
  $("quand").hidden = false;
  $("arreter").hidden = false;
  const fin = infos.monde.heures.at(-1);
  return { departs: [...Array(DEPARTS.nombre)].map((_, i) => premier + i * DEPARTS.ecart).filter((t) => t < fin) };
}));
$("arreter").addEventListener("click", () => {
  worker?.postMessage({ arreter: true });
  $("arreter").hidden = true;
  dire("On finit le départ en cours…");
});

function ajouterEssai(essai) {
  essais.push(essai);
  montrerEssais();
}

const plusRapide = () => essais.filter((e) => !e.erreur).sort((a, b) => a.duree - b.duree)[0];

function montrerEssais(choisi = null) {
  const mieux = plusRapide(), max = Math.max(...essais.map((e) => e.duree ?? 0));
  const heure = (e) => new Date(infos.run + e.t_dep * HEURE).toLocaleString("fr-FR", { weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  $("essais").replaceChildren(...essais.map((e) => {
    const ligne = document.createElement("li");
    if (e.erreur) {
      ligne.innerHTML = `<div class="refus"><span>${heure(e)}</span><span>pas de route</span></div>`;
      ligne.title = e.erreur;
      return ligne;
    }
    const bouton = document.createElement("button");
    bouton.type = "button";
    bouton.disabled = $("calculer").disabled;
    bouton.classList.toggle("mieux", e === mieux);
    bouton.setAttribute("aria-pressed", e === choisi);
    bouton.innerHTML = `<span>${heure(e)}</span><strong>${dureeTexte(e.duree)}</strong>
      <i style="width:${100 * e.duree / max}%"></i>
      <small>vent ${nombre(e.vent_max)} nd, vagues ${nombre(e.vagues_max, 1)} m${e === mieux ? ", le plus rapide" : ""}</small>`;
    bouton.onclick = () => choisirEssai(e);
    ligne.append(bouton);
    return ligne;
  }));
}

function choisirEssai(essai) {
  $("date").value = pourChamp(infos.run + essai.t_dep * HEURE);
  montrerRoute(structuredClone(essai));              // une copie : montrerRoute décale les longitudes
  montrerEssais(essai);
}

function finirEssais() {
  const mieux = plusRapide();
  if (mieux) {
    choisirEssai(mieux);
    return $("quand").scrollIntoView();
  }
  montrerEssais();
  dire("Aucun de ces départs ne convient. Essaie des limites plus hautes ou une autre date.", true);
}

// ---------------------------------------------------------------- Export GPX
$("gpx").addEventListener("click", () => {
  const points = route.points.map((p) => {
    const ms = route.debut + p.h * HEURE;
    return `    <rtept lat="${p.lat.toFixed(4)}" lon="${(modulo(p.lon + 180, 360) - 180).toFixed(4)}">`
      + `<time>${new Date(ms).toISOString().slice(0, 19)}Z</time><name>H+${Math.round(p.h * 100) / 100}</name></rtept>`;
  });
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Hent Avel" xmlns="http://www.topografix.com/GPX/1/1">
  <rte>
    <name>Hent Avel ${new Date(route.debut).toISOString().slice(0, 16).replace("T", " ")} UTC</name>
    <desc>Route théorique, ne pas utiliser pour naviguer.</desc>
${points.join("\n")}
  </rte>
</gpx>
`;
  const lien = document.createElement("a");
  lien.href = URL.createObjectURL(new Blob([gpx], { type: "application/gpx+xml" }));
  lien.download = `hent-avel-${new Date(route.debut).toISOString().slice(0, 13).replace("T", "-")}h.gpx`;
  lien.click();
  setTimeout(() => URL.revokeObjectURL(lien.href), 1000);
});

// ---------------------------------------------------------------- Au démarrage
occupe(true);
dire("Chargement de la météo…");
await preparerBateaux(() => { demarrerCalcul(); changement(); });
try {
  infos = await lireInfos();
  infos.run = Date.parse(infos.run);
  infos.fin = infos.run + infos.monde.heures.at(-1) * HEURE;
  occupe(false);
  dire("");
  $("prevision").textContent = `Prévision du ${dateTexte(infos.run)}, valable jusqu'au ${dateTexte(infos.fin)}.`;
  $("date").min = pourChamp(infos.run);
  $("date").max = pourChamp(infos.fin - HEURE);
  $("date").value = pourChamp(Math.min(Math.ceil(Date.now() / HEURE) * HEURE, infos.fin - HEURE));
  if (Date.now() - infos.run > 36 * HEURE) dire("Attention : cette prévision date de plus d'un jour et demi.", true);
} catch (erreur) {
  console.error(erreur);
  dire("La prévision de vent n'est pas disponible pour le moment. Réessaie dans quelques minutes.", true);
}

if (infos) {
  // Le vent et les vagues pour la carte, puis la route Brest -> Fastnet déjà calculée par le robot
  for (const nom of ["europe", "apercu"]) {
    chargerBloc(infos, nom).then((bloc) => { blocs[nom] = bloc; montrerMeteo(instantMeteo ?? undefined); }, console.error);
  }
  try {
    const exemple = await lireExemple();
    if (!exemple.erreur && !aPlacer.length && !worker && parDefaut()) {     // cette route est celle du bateau par défaut
      montrerRoute(exemple);
      $("date").value = pourChamp(route.debut);
    }
  } catch (erreur) {
    console.error(erreur);      // tant pis : le visiteur peut quand même calculer sa route
  }
}
