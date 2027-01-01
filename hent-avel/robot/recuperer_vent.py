"""Robot Hent Avel : télécharge la dernière prévision GFS et la découpe pour le site.

Lancé par GitHub (voir .github/workflows/vent-gfs.yml). Écrit dans le dossier donné :
  infos.json            date de la prévision et description des fichiers ci-dessous
  route.json            la route Brest -> Fastnet, affichée à l'ouverture de la page
  <date>/europe.bin     vent détaillé près de l'Europe : 0,25°, toutes les 3 h, 7 jours
  <date>/apercu.bin     vent du monde très simplifié, pour dessiner les flèches
  <date>/L_C.bin        vent du monde en carreaux de 30° (ligne L, colonne C) : 0,5°, 6 h, 16 jours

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

DOSSIER_SITE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(DOSSIER_SITE))
from routeur_web import POLAIRE_DEFAUT, Polaire, Vent, calculer, charger_cotes  # noqa: E402

# --- Réglages ---
EUROPE = {"nord": 60, "sud": 35, "ouest": -20, "est": 10}    # zone détaillée, en degrés
HEURES_EUROPE = list(range(0, 169, 3))
HEURES_MONDE = list(range(0, 385, 6))                        # GFS s'arrête à 384 h (16 jours)
CARREAU = 30                                                 # côté d'un carreau, en degrés
BREST, FASTNET = (48.3, -5.0), (51.4, -9.6)
SOURCE = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"         # copie publique de GFS


def adresse(run: datetime, h: int) -> str:
    return f"{SOURCE}/gfs.{run:%Y%m%d}/{run:%H}/atmos/gfs.t{run:%H}z.pgrb2.0p25.f{h:03d}"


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
            lire(adresse(run, HEURES_MONDE[-1]) + ".idx")
            return run
        except urllib.error.HTTPError:
            run -= timedelta(hours=6)
    raise SystemExit("Aucune prévision GFS récente trouvée.")


def carte(run: datetime, h: int) -> np.ndarray:
    """u et v à 10 m sur toute la Terre, en dixièmes de m/s : tableau (2, 721, 1440).

    Lignes de 90° N à 90° S, colonnes de 0 à 359,75° E, tous les 0,25°.
    """
    url = adresse(run, h)
    # L'index .idx donne la position de chaque variable : on ne télécharge que u et v,
    # soit environ 2 Mo au lieu de 500 Mo.
    lignes = [li.split(":") for li in lire(url + ".idx").decode().splitlines()]
    champs = {}
    for n, li in enumerate(lignes):
        if li[3] in ("UGRD", "VGRD") and li[4] == "10 m above ground":
            fin = int(lignes[n + 1][1]) - 1 if n + 1 < len(lignes) else ""
            message = eccodes.codes_new_from_message(lire(url, f"bytes={li[1]}-{fin}"))
            champs[li[3]] = eccodes.codes_get_values(message).reshape(721, 1440)
            eccodes.codes_release(message)
    uv = np.array([champs["UGRD"], champs["VGRD"]])
    if not np.isfinite(uv).all() or np.abs(uv).max() > 120:
        raise SystemExit(f"Vent incohérent à {h} h : on garde les données précédentes.")
    return np.round(uv * 10).astype("<i2")


def ecrire(chemin: Path, uv: np.ndarray) -> None:
    """Enregistre un bloc de vent compressé.

    On écrit l'écart avec la colonne précédente plutôt que la valeur : ce sont de petits nombres,
    qui se compressent beaucoup mieux. La page refait l'addition (voir donnees.js).
    """
    ecarts = np.diff(uv, axis=-1, prepend=np.zeros_like(uv[..., :1]))
    chemin.write_bytes(gzip.compress(ecarts.astype("<i2").tobytes(), 9, mtime=0))


def main(sortie: Path) -> None:
    run = derniere_prevision()
    print("Prévision GFS du", run)
    dossier = sortie / f"{run:%Y%m%d%H}"
    dossier.mkdir(parents=True, exist_ok=True)

    lignes = np.arange((90 - EUROPE["nord"]) * 4, (90 - EUROPE["sud"]) * 4 + 1)
    colonnes = np.arange(EUROPE["ouest"] * 4, EUROPE["est"] * 4 + 1) % 1440

    def preparer(h):                       # on ne garde en mémoire que ce qui sert
        c = carte(run, h)
        return (c[:, lignes][:, :, colonnes] if h in HEURES_EUROPE else None,
                c[:, ::2, ::2] if h in HEURES_MONDE else None)

    heures = sorted({*HEURES_EUROPE, *HEURES_MONDE})
    with ThreadPoolExecutor(6) as groupe:                      # 6 téléchargements à la fois
        cartes = list(groupe.map(preparer, heures))
    europe = np.stack([c[0] for c in cartes if c[0] is not None], axis=1)
    monde = np.stack([c[1] for c in cartes if c[1] is not None], axis=1)     # (2, heures, 361, 720)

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
