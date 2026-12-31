// Hent Avel : la page. Elle affiche la carte, le vent et la route.
// Le calcul lui-même est dans routeur_web.py, lancé par calcul.js.

// Les données préparées par le robot, dans la branche « donnees » du dépôt
const DONNEES = "https://raw.githubusercontent.com/youenlaurent-maker/youenlaurent/donnees/";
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

let vent = null;          // la prévision : { run (ms), u, v, nord, ouest, ... }
let route = null;         // la route affichée : { debut (ms), duree, points, ... }
let worker = null;        // le calcul, démarré seulement quand on en a besoin
let aPlacer = [];         // marqueurs qui attendent un clic sur la carte
let animation = null;

// ---------------------------------------------------------------- La carte
const carte = L.map("carte", { minZoom: 4 }).fitBounds([[47.6, -11], [52, -4]]);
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
  const { lat, lng } = marque.getLatLng();
  return [lat, lng];
}

function ecrirePoints() {
  for (const [marque, id] of [[depart, "texte-depart"], [arrivee, "texte-arrivee"]]) {
    const [lat, lon] = coordonnees(marque);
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
async function chargerVent() {
  const reponse = await fetch(DONNEES + "vent.json");
  if (!reponse.ok) throw new Error("vent.json : " + reponse.status);
  const texte = await reponse.text();
  const meta = JSON.parse(texte);
  const octets = Uint8Array.from(atob(meta.uv), (c) => c.charCodeAt(0));
  const uv = new Int16Array(octets.buffer);
  vent = { ...meta, texte, run: Date.parse(meta.run), u: uv.subarray(0, uv.length / 2), v: uv.subarray(uv.length / 2) };
  vent.fin = vent.run + (vent.nb_cartes - 1) * vent.pas_temps * HEURE;
}

// Flèches de vent, une par degré, à l'instant donné
function montrerVent(instant = dateChoisie()) {
  coucheVent.clearLayers();
  if (!vent || !(instant >= vent.run && instant <= vent.fin)) return;
  const t = (instant - vent.run) / HEURE / vent.pas_temps;
  const k = Math.min(Math.floor(t), vent.nb_cartes - 2);
  const w = t - k;
  const saut = Math.round(1 / vent.pas_grille);
  for (let i = 0; i < vent.nb_lat; i += saut) {
    for (let j = 0; j < vent.nb_lon; j += saut) {
      const a = (k * vent.nb_lat + i) * vent.nb_lon + j;
      const b = a + vent.nb_lat * vent.nb_lon;                       // même endroit, carte suivante
      const u = ((1 - w) * vent.u[a] + w * vent.u[b]) / 100;
      const v = ((1 - w) * vent.v[a] + w * vent.v[b]) / 100;
      const force = Math.hypot(u, v) * 1.943844;
      const couleur = FORCES.find(([limite]) => force < limite)[1];
      const angle = Math.atan2(u, v) * 180 / Math.PI;                // direction où VA l'air
      L.marker([vent.nord - i * vent.pas_grille, vent.ouest + j * vent.pas_grille], {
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

// ---------------------------------------------------------------- La route
function effacerRoute() {
  arreterAnimation();
  route = null;
  coucheRoute.clearLayers();
  $("resultat").hidden = true;
  $("temps").hidden = true;
  carte.invalidateSize();
}

function montrerRoute(resultat, run) {
  effacerRoute();
  route = { ...resultat, debut: run + resultat.t_dep * HEURE };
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
  $("duree").textContent = `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`;
  $("distance").textContent = `${nombre(route.distance)} milles`;
  $("heure-arrivee").textContent = dateTexte(route.debut + route.duree * HEURE);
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
  animation = setInterval(() => {
    curseur.value = Number(curseur.value) + 0.25;
    avancer();
    if (Number(curseur.value) >= Number(curseur.max)) arreterAnimation();
  }, 100);
});

// ---------------------------------------------------------------- Le calcul
// Python pèse une vingtaine de Mo : on ne le charge que si le visiteur s'en sert.
function demarrerCalcul() {
  if (worker || !vent) return;
  worker = new Worker("calcul.js", { type: "module" });
  worker.postMessage({ vent: vent.texte });
  worker.onmessage = ({ data }) => {
    if (data.progression) return dire(`Calcul en cours : ${data.progression} h de navigation explorées…`);
    occupe(false);
    if (data.resultat.erreur) return dire(data.resultat.erreur, true);
    dire("");
    montrerRoute(data.resultat, vent.run);
  };
  worker.onerror = () => {
    occupe(false);
    worker = null;
    dire("Le calcul n'a pas pu démarrer. Vérifie ta connexion, puis réessaie.", true);
  };
}

// Pendant le calcul, on bloque les réglages pour que la route corresponde à ce qui est affiché
function occupe(oui) {
  for (const id of ["calculer", "placer", "date"]) $(id).disabled = oui;
  for (const marque of [depart, arrivee]) marque.dragging[oui ? "disable" : "enable"]();
}

$("formulaire").addEventListener("submit", (evenement) => {
  evenement.preventDefault();
  const instant = dateChoisie();
  if (!(instant >= vent.run && instant < vent.fin)) {
    return dire(`Choisis une date avant le ${dateTexte(vent.fin)} : la prévision s'arrête là.`, true);
  }
  aPlacer = [];
  aider();
  effacerRoute();
  montrerVent();
  demarrerCalcul();
  occupe(true);
  dire("Préparation du calcul… La première fois, cela peut prendre une vingtaine de secondes.");
  worker.postMessage({ depart: coordonnees(depart), arrivee: coordonnees(arrivee), t_dep: (instant - vent.run) / HEURE });
});

// ---------------------------------------------------------------- Au démarrage
(async () => {
  occupe(true);
  dire("Chargement du vent…");
  try {
    await chargerVent();
  } catch (erreur) {
    console.error(erreur);
    return dire("La prévision de vent n'est pas disponible pour le moment. Réessaie dans quelques minutes.", true);
  }
  occupe(false);
  dire("");
  $("prevision").textContent = `Prévision du ${dateTexte(vent.run)}, valable jusqu'au ${dateTexte(vent.fin)}.`;
  const prochaine = Math.ceil(Date.now() / HEURE) * HEURE;
  $("date").min = pourChamp(vent.run);
  $("date").max = pourChamp(vent.fin - HEURE);
  $("date").value = pourChamp(Math.min(prochaine, vent.fin - HEURE));
  if (Date.now() - vent.run > 24 * HEURE) dire("Attention : cette prévision a plus de 24 heures.", true);

  // Bords de la zone couverte
  const sud = vent.nord - (vent.nb_lat - 1) * vent.pas_grille;
  const est = vent.ouest + (vent.nb_lon - 1) * vent.pas_grille;
  L.rectangle([[sud, vent.ouest], [vent.nord, est]], { color: "#10263b", weight: 1.5, dashArray: "6 6", fill: false, interactive: false }).addTo(carte);
  montrerVent();

  // Route Brest -> Fastnet déjà calculée par le robot
  try {
    const exemple = await (await fetch(DONNEES + "route.json")).json();
    if (!exemple.erreur && !aPlacer.length && !worker) {
      montrerRoute(exemple, Date.parse(exemple.run));
      $("date").value = pourChamp(route.debut);
    }
  } catch (erreur) {
    console.error(erreur);      // tant pis : le visiteur peut quand même calculer sa route
  }
})();
