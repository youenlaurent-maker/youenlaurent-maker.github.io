// Hent Avel : la page. Elle affiche la carte, le vent et la route.
// Le calcul lui-même est dans routeur_web.py, lancé par calcul.js.

import { lireInfos, lireExemple, chargerBloc, modulo } from "./donnees.js?v=3";
import { bateau, parDefaut, preparerBateaux } from "./bateaux.js?v=3";

const HEURE = 3600 * 1000;                      // une heure, en millisecondes

// Force du vent : [limite haute en nœuds, couleur, texte de la légende]
const FORCES = [
  [10, "#5b8fb0", "moins de 10 nd"],
  [20, "#1f5f96", "10 à 20 nd"],
  [30, "#6a3d9a", "20 à 30 nd"],
  [Infinity, "#a3123a", "plus de 30 nd"],
];

const $ = (id) => document.getElementById(id);  // raccourci pour attraper un élément de la page
const nombre = (x, n = 0) => x.toLocaleString("fr-FR", { minimumFractionDigits: n, maximumFractionDigits: n });
const dateTexte = (ms) => new Date(ms).toLocaleString("fr-FR",
  { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

let infos = null;         // la prévision : date (run, en ms) et description des fichiers
const blocs = {};         // vent disponible pour les flèches : europe, apercu (monde), trajet
let route = null;         // la route affichée : { debut (ms), duree, points, ... }
let worker = null;        // le calcul, démarré seulement quand on en a besoin
let aPlacer = [];         // marqueurs qui attendent un clic sur la carte
let animation = null;

// ---------------------------------------------------------------- La carte
const carte = L.map("carte", { minZoom: 2 }).fitBounds([[47.6, -11], [52, -4]]);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(carte);
const coucheVent = L.layerGroup().addTo(carte);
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
  boite.innerHTML = "<strong>Vent</strong><br>"
    + FORCES.map(([, couleur, texte]) => `<i style="background:${couleur}"></i>${texte}`).join("<br>");
  return boite;
};
legende.addTo(carte);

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
  dire("");
  montrerVent();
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

$("date").addEventListener("change", () => { demarrerCalcul(); changement(); });

// Le champ date travaille en heure locale, au format « 2026-12-31T16:00 »
function pourChamp(ms) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
const dateChoisie = () => new Date($("date").value).getTime();

// ---------------------------------------------------------------- Le vent
// Quel vent dessiner ? Le plus précis qui couvre le centre de la carte, sauf vu de loin.
function choisirBloc() {
  const centre = carte.getCenter();
  const couvre = (b) => b && centre.lat < b.nord && centre.lat > b.nord - b.nb_lat * b.pas
    && modulo(centre.lng - b.ouest, 360) < b.nb_lon * b.pas;
  if (carte.getZoom() >= 4 && couvre(blocs.trajet)) return blocs.trajet;
  if (carte.getZoom() >= 5 && couvre(blocs.europe)) return blocs.europe;
  return blocs.apercu;
}

// Flèches de vent à l'instant donné, seulement dans la partie visible de la carte
let instantVent = null;
function montrerVent(instant = dateChoisie()) {
  instantVent = instant;
  coucheVent.clearLayers();
  const bloc = infos && choisirBloc();
  if (!bloc) return;
  const t = (instant - infos.run) / HEURE;
  const h = bloc.heures;
  if (!(t >= 0 && t <= h.at(-1))) return;
  const k = Math.min(h.findLastIndex((x) => x <= t), h.length - 2);
  const w = (t - h[k]) / (h[k + 1] - h[k]);
  const taille = bloc.nb_lat * bloc.nb_lon;                          // points par carte
  const v0 = h.length * taille;                                      // où commencent les cartes de v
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
      const u = ((1 - w) * bloc.uv[a] + w * bloc.uv[a + taille]) / 10;
      const v = ((1 - w) * bloc.uv[v0 + a] + w * bloc.uv[v0 + a + taille]) / 10;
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
      }).addTo(coucheVent);
    }
  }
}
carte.on("moveend", () => montrerVent(instantVent ?? undefined));   // carte déplacée ou zoomée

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

  const minutes = Math.round(route.duree * 60);
  $("duree").textContent = route.duree < 72
    ? `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`
    : `${Math.floor(route.duree / 24)} j ${Math.floor(route.duree % 24)} h`;
  $("distance").textContent = `${nombre(route.distance)} milles`;
  $("heure-arrivee").textContent = dateTexte(route.debut + route.duree * HEURE);
  $("fiabilite").textContent = route.t_dep + route.duree > 7 * 24
    ? "Une partie de cette route dépasse 7 jours de prévision : au-delà, le vent annoncé est peu fiable." : "";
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
  $("bateau").textContent = `${nombre(p[k].vitesse, 1)} nd au ${p[k].cap}°`;
  montrerVent(route.debut + h * HEURE);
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
  worker = new Worker("calcul.js?v=3", { type: "module" });
  worker.onmessage = ({ data }) => {
    if (data.message) return dire(data.message);
    occupe(false);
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
  for (const id of ["calculer", "placer", "date", "changer-bateau", "pourcentage"]) $(id).disabled = oui;
  for (const marque of [depart, arrivee]) marque.dragging[oui ? "disable" : "enable"]();
}

$("formulaire").addEventListener("submit", (evenement) => {
  evenement.preventDefault();
  const instant = dateChoisie();
  if (!(instant >= infos.run && instant < infos.fin)) {
    return dire(`Choisis une date entre le ${dateTexte(infos.run)} et le ${dateTexte(infos.fin)}.`, true);
  }
  aPlacer = [];
  aider();
  effacerRoute();
  montrerVent();
  demarrerCalcul();
  occupe(true);
  dire("Préparation du calcul… La première fois, cela peut prendre une vingtaine de secondes.");
  const [lat1, lon1] = coordonnees(depart);
  let [lat2, lon2] = coordonnees(arrivee);
  lon2 += Math.round((lon1 - lon2) / 360) * 360;      // par le côté le plus court, quitte à passer les 180°
  worker.postMessage({ infos, depart: [lat1, lon1], arrivee: [lat2, lon2], t_dep: (instant - infos.run) / HEURE, ...bateau() });
});

// ---------------------------------------------------------------- Au démarrage
occupe(true);
dire("Chargement du vent…");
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
  // Le vent pour les flèches, puis la route Brest -> Fastnet déjà calculée par le robot
  for (const nom of ["europe", "apercu"]) {
    chargerBloc(infos, nom).then((bloc) => { blocs[nom] = bloc; montrerVent(instantVent ?? undefined); }, console.error);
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
