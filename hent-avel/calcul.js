// Le calcul de la route, dans un « worker » : un programme qui tourne à côté de la page,
// pour qu'elle ne se fige pas pendant ce temps. Il fait tourner routeur_web.py avec Pyodide.
import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs";
import { telecharger, chargerBloc, chargerCarreaux, chargerCotes, carreauxDe } from "./donnees.js?v=3";

const local = (nom) => new URL(nom, import.meta.url);
const dire = (message) => postMessage({ message });

// Chargement de Python, une seule fois
const pret = (async () => {
  const [py, routeur] = await Promise.all([loadPyodide(), telecharger(local("routeur_web.py?v=3")).then((r) => r.text())]);
  await py.loadPackage(["numpy", "shapely"]);
  py.FS.writeFile("routeur_web.py", routeur);
  py.runPython(`
import sys, json
sys.path.insert(0, ".")
from routeur_web import POLAIRE_DEFAUT, Polaire, Vent, charger_cotes, calculer, zone_utile

def charger(meta, octets, morceaux):
    global vent, cotes
    vent = Vent(json.loads(meta), octets.to_bytes())
    cotes = charger_cotes(json.loads(morceaux))

def choisir_polaire(texte, pourcentage):
    global polaire
    polaire = Polaire(json.loads(texte) or POLAIRE_DEFAUT, pourcentage)

def lancer(lat1, lon1, lat2, lon2, t_dep, progression):
    return json.dumps(calculer(lat1, lon1, lat2, lon2, vent, polaire, cotes, t_dep, progression))

def zone(*points):
    return json.dumps(zone_utile(*points))
`);
  return py;
})();
pret.catch(() => {});      // l'erreur sera signalée au moment du calcul

let charge = null;         // nom de la zone actuellement chargée, pour ne pas la recharger
let bloc = null;           // son vent, renvoyé à la page pour dessiner les flèches

async function chargerZone(py, nom, lireBloc, lireCotes) {
  if (charge === nom) return;
  dire("Téléchargement du vent autour du trajet…");
  const [vent, cotes] = await Promise.all([lireBloc(), lireCotes()]);
  const { uv, ...meta } = vent;
  py.globals.get("charger")(JSON.stringify(meta), new Uint8Array(uv.buffer), JSON.stringify(cotes));
  bloc = vent;
  charge = nom;
}

async function router({ infos, depart, arrivee, t_dep, polaire, pourcentage }) {
  const py = await pret;
  py.globals.get("choisir_polaire")(JSON.stringify(polaire), pourcentage);     // null = polaire par défaut
  const lancer = () => JSON.parse(py.globals.get("lancer")(...depart, ...arrivee, t_dep,
    (h) => { if (h % 6 === 0) dire(`Calcul en cours : ${h} h de navigation explorées…`); }));

  // 1. Trajet en Europe : on essaie d'abord le vent détaillé
  const e = infos.europe;
  const dedans = ([lat, lon]) => lat < e.nord - 1 && lat > e.nord - (e.nb_lat - 1) * e.pas + 1
    && lon > e.ouest + 1 && lon < e.ouest + (e.nb_lon - 1) * e.pas - 1;
  if (dedans(depart) && dedans(arrivee) && t_dep < e.heures.at(-1)) {
    await chargerZone(py, infos.dossier + "europe", () => chargerBloc(infos, "europe"),
      async () => [[await (await telecharger(local("cotes/europe.json"))).text(), 0]]);
    const resultat = lancer();
    if (!resultat.agrandir && !resultat.prevision_courte) return { ...resultat, detail: true };
  }

  // 2. Sinon, le vent du monde : seulement les carreaux autour du trajet
  let zone = JSON.parse(py.globals.get("zone")(...depart, ...arrivee));
  for (let essai = 1; ; essai++) {
    const carreaux = carreauxDe(zone, infos.monde.carreau);
    await chargerZone(py, infos.dossier + JSON.stringify(carreaux), () => chargerCarreaux(infos, carreaux),
      () => chargerCotes(carreaux, infos.monde.carreau));
    const resultat = lancer();
    if (!resultat.agrandir || essai === 2) return { ...resultat, detail: false };
    // La route touche le bord : un meilleur chemin existe peut-être plus loin. On élargit et on recommence.
    dire("La route passe au bord de la zone : on l'agrandit et on recommence…");
    zone = [zone[0] + 15, zone[1] - 15, zone[2] - 20, zone[3] + 20];
  }
}

// Les demandes sont traitées une par une, dans l'ordre
let file = Promise.resolve();
onmessage = ({ data }) => {
  if (data.depart) {
    file = file.then(() => router(data)).then(
      (resultat) => postMessage({ resultat, bloc }),
      (erreur) => {
        console.error(erreur);
        postMessage({ resultat: { erreur: "Le calcul n'a pas pu se faire. Recharge la page : une nouvelle prévision est peut-être arrivée." } });
      });
  }
};
