// Le calcul de la route, dans un « worker » : un programme qui tourne à côté de la page,
// pour qu'elle ne se fige pas pendant ce temps. Il fait tourner routeur_web.py avec Pyodide.
import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs";

async function texte(adresse) {
  const reponse = await fetch(adresse);
  if (!reponse.ok) throw new Error(adresse + " : " + reponse.status);
  return reponse.text();
}

// Chargement de Python, une seule fois
const pret = (async () => {
  const [py, routeur, cotes] = await Promise.all([
    loadPyodide(), texte("routeur_web.py"), texte("cotes.geojson"),
  ]);
  await py.loadPackage(["numpy", "shapely"]);
  py.FS.writeFile("routeur_web.py", routeur);
  py.globals.set("texte_cotes", cotes);
  py.runPython(`
import sys, json
sys.path.insert(0, ".")
from routeur_web import Vent, charger_cotes, calculer
cotes = charger_cotes(texte_cotes)

def charger_vent(texte):
    global vent
    vent = Vent(json.loads(texte))

def lancer(lat1, lon1, lat2, lon2, t_dep, progression):
    return json.dumps(calculer(lat1, lon1, lat2, lon2, vent, cotes, t_dep, progression))
`);
  return py;
})();
pret.catch(() => {});      // l'erreur sera signalée au moment du calcul

onmessage = async ({ data }) => {
  try {
    const py = await pret;
    if (data.vent) py.globals.get("charger_vent")(data.vent);
    if (data.depart) {
      const resultat = py.globals.get("lancer")(...data.depart, ...data.arrivee, data.t_dep,
        (heures) => postMessage({ progression: heures }));
      postMessage({ resultat: JSON.parse(resultat) });
    }
  } catch (erreur) {
    console.error(erreur);
    postMessage({ resultat: { erreur: "Le calcul n'a pas pu démarrer. Vérifie ta connexion, puis recharge la page." } });
  }
};
