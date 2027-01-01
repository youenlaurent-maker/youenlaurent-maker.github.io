// Le calcul de la route, dans un « worker » : un programme qui tourne à côté de la page,
// pour qu'elle ne se fige pas pendant ce temps. Il fait tourner routeur_web.py avec Pyodide.
import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs";
import { telecharger, chargerBloc, chargerCarreaux, chargerCotes, carreauxDe } from "./donnees.js?v=6";

const local = (nom) => new URL(nom, import.meta.url);
const dire = (message) => postMessage({ message });

// Chargement de Python, une seule fois
const pret = (async () => {
  const [py, routeur] = await Promise.all([loadPyodide(), telecharger(local("routeur_web.py?v=6")).then((r) => r.text())]);
  await py.loadPackage(["numpy", "shapely"]);
  py.FS.writeFile("routeur_web.py", routeur);
  py.runPython(`
import sys, json
sys.path.insert(0, ".")
from routeur_web import POLAIRE_DEFAUT, Polaire, Vent, charger_cotes, calculer, zone_utile

zones = {}       # les deux dernières zones chargées : nom -> (vent, côtes)

def charger(nom, meta, octets, morceaux):
    if len(zones) == 2:
        del zones[next(iter(zones))]
    zones[nom] = Vent(json.loads(meta), octets.to_bytes()), charger_cotes(json.loads(morceaux))

def choisir_polaire(texte, pourcentage):
    global polaire
    polaire = Polaire(json.loads(texte) or POLAIRE_DEFAUT, pourcentage)

def lancer(nom, lat1, lon1, lat2, lon2, t_dep, vent_max, vagues_max, progression):
    vent, cotes = zones[nom]
    return json.dumps(calculer(lat1, lon1, lat2, lon2, vent, polaire, cotes, t_dep, progression,
                               vent_max or None, vagues_max or None))      # 0 = pas de limite

def zone(*points):
    return json.dumps(zone_utile(*points))
`);
  return py;
})();
pret.catch(() => {});      // l'erreur sera signalée au moment du calcul

const blocs = new Map();   // mêmes zones que dans Python, renvoyées à la page pour dessiner le vent et les vagues

async function chargerZone(py, nom, lireBloc, lireCotes) {
  if (blocs.has(nom)) return nom;
  dire("Téléchargement du vent et des vagues autour du trajet…");
  const [bloc, cotes] = await Promise.all([lireBloc(), lireCotes()]);
  const { valeurs, ...meta } = bloc;
  py.globals.get("charger")(nom, JSON.stringify(meta), new Uint8Array(valeurs.buffer), JSON.stringify(cotes));
  if (blocs.size === 2) blocs.delete(blocs.keys().next().value);
  blocs.set(nom, bloc);
  return nom;
}

// Une route. Sortie : { resultat, zone } ; zone = nom des données utilisées
async function router(py, { infos, depart, arrivee, t_dep, vent_max, vagues_max }, raconter = true) {
  const lancer = (zone) => JSON.parse(py.globals.get("lancer")(zone, ...depart, ...arrivee, t_dep, vent_max, vagues_max,
    (h) => { if (raconter && h % 6 === 0) dire(`Calcul en cours : ${h} h de navigation explorées…`); }));

  // 1. Trajet en Europe : on essaie d'abord les données détaillées
  const e = infos.europe;
  const dedans = ([lat, lon]) => lat < e.nord - 1 && lat > e.nord - (e.nb_lat - 1) * e.pas + 1
    && lon > e.ouest + 1 && lon < e.ouest + (e.nb_lon - 1) * e.pas - 1;
  if (dedans(depart) && dedans(arrivee) && t_dep < e.heures.at(-1)) {
    const zone = await chargerZone(py, infos.dossier + "europe", () => chargerBloc(infos, "europe"),
      async () => [[await (await telecharger(local("cotes/europe.json?v=6"))).text(), 0]]);
    const resultat = lancer(zone);
    if (!resultat.agrandir && !resultat.prevision_courte) return { resultat, zone };
  }

  // 2. Sinon, les données du monde : seulement les carreaux autour du trajet
  let limites = JSON.parse(py.globals.get("zone")(...depart, ...arrivee));
  for (let essai = 1; ; essai++) {
    const carreaux = carreauxDe(limites, infos.monde.carreau);
    const zone = await chargerZone(py, infos.dossier + JSON.stringify(carreaux), () => chargerCarreaux(infos, carreaux),
      () => chargerCotes(carreaux, infos.monde.carreau));
    const resultat = lancer(zone);
    if (!resultat.agrandir || essai === 2) return { resultat, zone };
    // La route touche le bord : un meilleur chemin existe peut-être plus loin. On élargit et on recommence.
    if (raconter) dire("La route passe au bord de la zone : on l'agrandit et on recommence…");
    limites = [limites[0] + 15, limites[1] - 15, limites[2] - 20, limites[3] + 20];
  }
}

let arret = false;         // le visiteur a demandé d'arrêter la comparaison

// « Quand partir ? » : la même route, pour chaque heure de départ. Les résultats partent au fur et à mesure.
async function comparer(py, demande) {
  arret = false;
  let derniere = null;
  for (const [i, t_dep] of demande.departs.entries()) {
    dire(`Départ ${i + 1} sur ${demande.departs.length}…`);
    const { resultat, zone } = await router(py, { ...demande, t_dep }, false);
    derniere = zone;
    postMessage({ essai: { ...resultat, t_dep } });
    await new Promise((suite) => setTimeout(suite));       // laisse arriver une demande d'arrêt
    if (arret) break;
  }
  postMessage({ fini: true, bloc: blocs.get(derniere) });
}

// Les demandes sont traitées une par une, dans l'ordre
let file = Promise.resolve();
onmessage = ({ data }) => {
  if (data.arreter) arret = true;
  if (!data.depart) return;
  file = file.then(async () => {
    const py = await pret;
    py.globals.get("choisir_polaire")(JSON.stringify(data.polaire), data.pourcentage);     // null = polaire par défaut
    if (data.departs) return comparer(py, data);
    const { resultat, zone } = await router(py, data);
    postMessage({ resultat, bloc: blocs.get(zone) });
  }).catch((erreur) => {
    console.error(erreur);
    postMessage({ resultat: { erreur: "Le calcul n'a pas pu se faire. Recharge la page : une nouvelle prévision est peut-être arrivée." } });
  });
};
