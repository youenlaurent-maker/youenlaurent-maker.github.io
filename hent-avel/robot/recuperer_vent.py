"""Robot Hent Avel : télécharge la dernière prévision GFS et la découpe pour le site.

Lancé par GitHub (voir .github/workflows/vent-gfs.yml). Écrit dans le dossier donné :
  infos.json            date de la prévision et description des fichiers ci-dessous
  route.json            la route Brest -> Fastnet, affichée à l'ouverture de la page
  <date>/europe.bin     vent et vagues détaillés près de l'Europe : 0,25°, toutes les 3 h, 7 jours
  <date>/apercu.bin     vent et vagues du monde très simplifiés, pour dessiner la carte
  <date>/L_C.bin        vent et vagues du monde en carreaux de 30° (ligne L, colonne C) : 0,5°, 6 h, 16 jours

Essai : python recuperer_vent.py donnees
"""
import gzip
import json
import math
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import eccodes
import numpy as np
import shapely

DOSSIER_SITE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(DOSSIER_SITE))
from routeur_web import POLAIRE_DEFAUT, Polaire, Vent, calculer, charger_cotes  # noqa: E402

# --- Réglages ---
EUROPE = {"nord": 60, "sud": 35, "ouest": -20, "est": 10}    # zone détaillée, en degrés
HEURES_EUROPE = list(range(0, 169, 3))
HEURES_MONDE = list(range(0, 385, 6))                        # GFS s'arrête à 384 h (16 jours)
CARREAU = 30                                                 # côté d'un carreau, en degrés
BREST, FASTNET = (48.3, -5.0), (51.4, -9.6)
FORMAT = "d"          # à changer si le contenu des fichiers change : le navigateur garde les anciens en mémoire
SOURCE = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"         # copie publique de GFS


def adresse(run: datetime, h: int, vagues: bool = False) -> str:
    dossier = f"{SOURCE}/gfs.{run:%Y%m%d}/{run:%H}"
    if vagues:
        return f"{dossier}/wave/gridded/gfswave.t{run:%H}z.global.0p25.f{h:03d}.grib2"
    return f"{dossier}/atmos/gfs.t{run:%H}z.pgrb2.0p25.f{h:03d}"


def lire(url: str, plage: str | None = None) -> bytes:
    """Télécharge une adresse (ou seulement une plage d'octets), avec 4 essais."""
    for essai in range(4):
        try:
            requete = urllib.request.Request(url, headers={"Range": plage} if plage else {})
            with urllib.request.urlopen(requete, timeout=60) as reponse:
                return reponse.read()
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):        # le fichier n'existe pas (encore) : inutile d'insister
                raise
            erreur = e
        except OSError as e:
            erreur = e
        time.sleep(2 ** essai)
    raise erreur


def derniere_prevision() -> datetime:
    """Date du dernier run GFS complet (il y en a un toutes les 6 h)."""
    maintenant = datetime.now(timezone.utc)
    run = maintenant.replace(hour=maintenant.hour // 6 * 6, minute=0, second=0, microsecond=0)
    for _ in range(8):
        try:
            for vagues in (False, True):
                lire(adresse(run, HEURES_MONDE[-1], vagues) + ".idx")
            return run
        except urllib.error.HTTPError:
            run -= timedelta(hours=6)
    raise SystemExit("Aucune prévision GFS récente trouvée.")


def champs(url: str, voulus: dict) -> list[np.ndarray]:
    """Lit quelques variables d'un fichier GRIB. voulus = {nom: niveau}.

    L'index .idx donne la position de chaque variable : on ne télécharge que celles-là,
    soit environ 2 Mo au lieu de 500 Mo pour le vent.
    """
    lignes = [li.split(":") for li in lire(url + ".idx").decode().splitlines()]
    trouves = {}
    for n, li in enumerate(lignes):
        if voulus.get(li[3]) == li[4]:
            fin = int(lignes[n + 1][1]) - 1 if n + 1 < len(lignes) else ""
            message = eccodes.codes_new_from_message(lire(url, f"bytes={li[1]}-{fin}"))
            trouves[li[3]] = eccodes.codes_get_values(message).reshape(721, 1440)
            eccodes.codes_release(message)
    return [trouves[nom] for nom in voulus]


def boucher(vagues: np.ndarray, fois: int = 3) -> np.ndarray:
    """Prolonge les vagues de quelques points vers la terre, pour pouvoir interpoler près des côtes.

    Un point sans donnée prend la moyenne de ses voisins connus. Ce qui reste inconnu
    (terres, mer Noire, grands lacs, banquise) vaut 0.
    """
    for _ in range(fois):
        voisins = np.stack([np.roll(vagues, (i, j), (0, 1)) for i in (-1, 0, 1) for j in (-1, 0, 1)])
        connus = np.isfinite(voisins)
        somme = np.where(connus, voisins, 0).sum(0)
        vagues = np.where(np.isfinite(vagues), vagues, somme / np.where(connus.any(0), connus.sum(0), np.nan))
    return np.nan_to_num(vagues)


def points_a_terre() -> np.ndarray:
    """True pour chaque point de la grille GFS situé à terre, d'après les côtes du site : tableau (721, 1440)."""
    terre = np.zeros((721, 1440), bool)
    n = CARREAU * 4                                            # points par côté de carreau
    for ligne in range(5):                                     # de 90° N à 60° S
        for colonne in range(12):
            cotes = charger_cotes([((DOSSIER_SITE / "cotes" / f"{ligne}_{colonne}.json").read_text(), 0)])
            ouest = CARREAU * colonne - (360 if colonne >= 6 else 0)
            lon, lat = np.meshgrid(ouest + np.arange(n) / 4, 90 - CARREAU * ligne - np.arange(n) / 4)
            terre[ligne * n:(ligne + 1) * n, colonne * n:(colonne + 1) * n] = shapely.intersects_xy(cotes, lon, lat)
    return terre


def carte(run: datetime, h: int, terre: np.ndarray) -> np.ndarray:
    """u et v à 10 m en dixièmes de m/s, puis hauteur des vagues en dixièmes de m : tableau (3, 721, 1440).

    Une hauteur de vagues négative = point à terre : la page n'y dessine ni vent ni vagues.
    La valeur sert au calcul près des côtes ; -1 = point à terre sans donnée.
    Lignes de 90° N à 90° S, colonnes de 0 à 359,75° E, tous les 0,25°.
    """
    u, v = champs(adresse(run, h), {"UGRD": "10 m above ground", "VGRD": "10 m above ground"})
    [vagues] = champs(adresse(run, h, vagues=True), {"HTSGW": "surface"})
    vagues = np.where(vagues > 1000, np.nan, vagues)           # 9999 = pas de donnée (terre)
    if not np.isfinite([u, v]).all() or np.abs([u, v]).max() > 120 or not 1 < np.nanmax(vagues) < 40:
        raise SystemExit(f"Données incohérentes à {h} h : on garde les précédentes.")
    vagues = boucher(vagues)
    vagues = np.where(terre, -np.maximum(vagues, 0.1), vagues)
    return np.round(np.array([u, v, vagues]) * 10).astype("<i2")


def ecrire(chemin: Path, bloc: np.ndarray) -> None:
    """Enregistre un bloc de données compressé.

    On écrit l'écart avec la colonne précédente plutôt que la valeur : ce sont de petits nombres,
    qui se compressent beaucoup mieux. La page refait l'addition (voir donnees.js).
    """
    ecarts = np.diff(bloc, axis=-1, prepend=np.zeros_like(bloc[..., :1]))
    chemin.write_bytes(gzip.compress(ecarts.astype("<i2").tobytes(), 9, mtime=0))


def main(sortie: Path) -> None:
    run = derniere_prevision()
    print("Prévision GFS du", run)
    dossier = sortie / f"{run:%Y%m%d%H}{FORMAT}"
    dossier.mkdir(parents=True, exist_ok=True)

    lignes = np.arange((90 - EUROPE["nord"]) * 4, (90 - EUROPE["sud"]) * 4 + 1)
    colonnes = np.arange(EUROPE["ouest"] * 4, EUROPE["est"] * 4 + 1) % 1440

    terre = points_a_terre()

    def preparer(h):                       # on ne garde en mémoire que ce qui sert
        c = carte(run, h, terre)
        return (c[:, lignes][:, :, colonnes] if h in HEURES_EUROPE else None,
                c[:, ::2, ::2] if h in HEURES_MONDE else None)

    heures = sorted({*HEURES_EUROPE, *HEURES_MONDE})
    with ThreadPoolExecutor(6) as groupe:                      # 6 téléchargements à la fois
        cartes = list(groupe.map(preparer, heures))
    europe = np.stack([c[0] for c in cartes if c[0] is not None], axis=1)
    monde = np.stack([c[1] for c in cartes if c[1] is not None], axis=1)     # (3, heures, 361, 720)

    ecrire(dossier / "europe.bin", europe)
    apercu = monde[:, :, :301:5, ::5]                          # un point tous les 2,5°, jusqu'à 60° S
    ecrire(dossier / "apercu.bin", apercu)
    n = CARREAU * 2
    for ligne in range(5):                                     # de 90° N à 60° S
        for colonne in range(12):                              # de 0 à 360° E
            ecrire(dossier / f"{ligne}_{colonne}.bin",
                   monde[:, :, ligne * n:(ligne + 1) * n, colonne * n:(colonne + 1) * n])

    infos = {
        "run": run.strftime("%Y-%m-%dT%H:%M:%SZ"), "dossier": dossier.name,
        "europe": {"nord": EUROPE["nord"], "ouest": EUROPE["ouest"], "pas": 0.25,
                   "nb_lat": europe.shape[2], "nb_lon": europe.shape[3], "heures": HEURES_EUROPE},
        "apercu": {"nord": 90, "ouest": 0, "pas": 2.5,
                   "nb_lat": apercu.shape[2], "nb_lon": apercu.shape[3], "heures": HEURES_MONDE},
        "monde": {"carreau": CARREAU, "pas": 0.5, "heures": HEURES_MONDE},
    }

    # Route affichée à l'ouverture : départ à la prochaine heure ronde
    cotes = charger_cotes([((DOSSIER_SITE / "cotes" / "europe.json").read_text(encoding="utf-8"), 0)])
    t_dep = math.ceil((datetime.now(timezone.utc) - run).total_seconds() / 3600)
    route = calculer(*BREST, *FASTNET, Vent(infos["europe"], europe.tobytes()),
                     Polaire(POLAIRE_DEFAUT), cotes, t_dep)
    print("Brest -> Fastnet :", route.get("erreur") or f"{route['duree']} h")
    (sortie / "route.json").write_text(json.dumps(route, ensure_ascii=False), encoding="utf-8")
    (sortie / "infos.json").write_text(json.dumps(infos), encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1] if len(sys.argv) > 1 else "donnees"))
