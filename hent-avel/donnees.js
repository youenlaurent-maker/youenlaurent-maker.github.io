// Lecture des données préparées par le robot. Utilisé par la page (app.js) et par le calcul (calcul.js).
// Un « bloc » = { nord, ouest, pas, nb_lat, nb_lon, heures, valeurs } : valeurs contient toutes les cartes de u,
// puis celles de v (vent, en dixièmes de m/s), puis celles de la hauteur des vagues (en dixièmes de mètre).
const CHAMPS = 3;
const DONNEES = new URL("donnees/", import.meta.url).href;

export async function telecharger(adresse, options) {
  const reponse = await fetch(adresse, options);
  if (!reponse.ok) throw new Error(`${adresse} : ${reponse.status}`);
  return reponse;
}

export const lireInfos = async () => (await telecharger(DONNEES + "infos.json", { cache: "no-cache" })).json();
export const lireExemple = async () => (await telecharger(DONNEES + "route.json", { cache: "no-cache" })).json();

// Télécharge et décompresse un fichier de données. nb_lon sert à refaire l'addition des écarts.
async function lireFichier(dossier, nom, nb_lon) {
  const reponse = await telecharger(`${DONNEES}${dossier}/${nom}.bin`);
  const flux = reponse.body.pipeThrough(new DecompressionStream("gzip"));
  const valeurs = new Int16Array(await new Response(flux).arrayBuffer());
  for (let i = 0; i < valeurs.length; i++) if (i % nb_lon) valeurs[i] += valeurs[i - 1];
  return valeurs;
}

// nom = "europe" ou "apercu"
export async function chargerBloc(infos, nom) {
  return { ...infos[nom], valeurs: await lireFichier(infos.dossier, nom, infos[nom].nb_lon) };
}

// Numéros des carreaux qui couvrent une zone. Une colonne peut être négative ou dépasser 11 :
// la colonne -1 est la même que la 11, vue de l'autre côté de la Terre.
export function carreauxDe([nord, sud, ouest, est], cote) {
  const lignes = [], colonnes = [];
  for (let l = Math.max(0, Math.floor((90 - nord) / cote)); l <= Math.min(4, Math.floor((90 - sud) / cote)); l++) lignes.push(l);
  for (let c = Math.floor(ouest / cote); c <= Math.floor(est / cote); c++) colonnes.push(c);
  return { lignes, colonnes };
}

// Charge les carreaux et les assemble en un seul bloc
export async function chargerCarreaux(infos, { lignes, colonnes }) {
  const { carreau, pas, heures } = infos.monde;
  const n = carreau / pas;                                // points par côté de carreau
  const nb_lat = lignes.length * n, nb_lon = colonnes.length * n;
  const valeurs = new Int16Array(CHAMPS * heures.length * nb_lat * nb_lon);
  await Promise.all(lignes.flatMap((l, i) => colonnes.map(async (c, j) => {
    const morceau = await lireFichier(infos.dossier, `${l}_${modulo(c, 12)}`, n);
    for (let carte = 0; carte < CHAMPS * heures.length; carte++) {
      for (let k = 0; k < n; k++) {                       // on recopie ligne par ligne
        const source = (carte * n + k) * n;
        valeurs.set(morceau.subarray(source, source + n), (carte * nb_lat + i * n + k) * nb_lon + j * n);
      }
    }
  })));
  return { nord: 90 - lignes[0] * carreau, ouest: colonnes[0] * carreau, pas, nb_lat, nb_lon, heures, valeurs };
}

// Les côtes des mêmes carreaux : liste de [texte GeoJSON, décalage en longitude]
export function chargerCotes({ lignes, colonnes }, cote) {
  return Promise.all(lignes.flatMap((l) => colonnes.map(async (c) => {
    const k = modulo(c, 12);
    const ouest = k * cote - (k * cote >= 180 ? 360 : 0);      // bord ouest du fichier, entre -180 et 180
    return [await (await telecharger(new URL(`cotes/${l}_${k}.json?v=7`, import.meta.url))).text(), c * cote - ouest];
  })));
}

export const modulo = (a, n) => ((a % n) + n) % n;          // en JS, -1 % 12 vaut -1 : on veut 11
