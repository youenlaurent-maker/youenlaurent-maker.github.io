"""Robot Hent Avel : télécharge la dernière prévision GFS et prépare les données du site.

Lancé par GitHub (voir .github/workflows/vent-gfs.yml). Écrit dans le dossier donné :
  vent.json  le vent sur toute la zone, et sa description (limites, pas, date de la prévision)
  route.json la route Brest -> Fastnet, affichée à l'ouverture de la page

Essai : python recuperer_vent.py donnees
"""
import base64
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
from routeur_web import Vent, calculer, charger_cotes  # noqa: E402

# --- Réglages : pour agrandir la zone, changer ces nombres et refaire cotes.geojson ---
NORD, SUD, OUEST, EST = 53, 43, -12, 3      # degrés
PAS_GRILLE = 0.25                           # degrés (celui de GFS)
PAS_TEMPS, DUREE = 3, 120                   # heures

BREST, FASTNET = (48.3, -5.0), (51.4, -9.6)
SOURCE = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"    # copie publique de GFS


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
    """Date du dernier run GFS complet jusqu'à DUREE heures (il y en a un toutes les 6 h)."""
    maintenant = datetime.now(timezone.utc)
    run = maintenant.replace(hour=maintenant.hour // 6 * 6, minute=0, second=0, microsecond=0)
    for _ in range(8):
        try:
            lire(adresse(run, DUREE) + ".idx")
            return run
        except urllib.error.HTTPError:
            run -= timedelta(hours=6)
    raise SystemExit("Aucune prévision GFS récente trouvée.")


def carte(run: datetime, h: int) -> tuple[np.ndarray, np.ndarray]:
    """u et v à 10 m (m/s) sur la zone, à l'échéance h. Lignes du nord au sud."""
    url = adresse(run, h)
    # L'index .idx donne la position de chaque variable : on ne télécharge que u et v,
    # soit environ 2 Mo au lieu de 500 Mo.
    lignes = [li.split(":") for li in lire(url + ".idx").decode().splitlines()]
    champs = {}
    for n, li in enumerate(lignes):
        if li[3] in ("UGRD", "VGRD") and li[4] == "10 m above ground":
            fin = int(lignes[n + 1][1]) - 1 if n + 1 < len(lignes) else ""
            message = eccodes.codes_new_from_message(lire(url, f"bytes={li[1]}-{fin}"))
            ni, nj = eccodes.codes_get(message, "Nj"), eccodes.codes_get(message, "Ni")
            champs[li[3]] = eccodes.codes_get_values(message).reshape(ni, nj)
            eccodes.codes_release(message)
    # Grille GFS : latitudes de 90 à -90, longitudes de 0 à 359,75
    i = np.arange(round((90 - NORD) / PAS_GRILLE), round((90 - SUD) / PAS_GRILLE) + 1)
    j = np.arange(round(OUEST / PAS_GRILLE), round(EST / PAS_GRILLE) + 1) % round(360 / PAS_GRILLE)
    return champs["UGRD"][np.ix_(i, j)], champs["VGRD"][np.ix_(i, j)]


def main(sortie: Path) -> None:
    run = derniere_prevision()
    print("Prévision GFS du", run)
    heures = range(0, DUREE + 1, PAS_TEMPS)
    with ThreadPoolExecutor(6) as groupe:                      # 6 téléchargements à la fois
        cartes = list(groupe.map(lambda h: carte(run, h), heures))
    uv = np.array(cartes).swapaxes(0, 1)                       # (2, cartes, lignes, colonnes)
    if not np.isfinite(uv).all() or np.abs(uv).max() > 100:
        raise SystemExit("Vent incohérent : on garde les données précédentes.")
    octets = np.round(uv * 100).astype("<i2").tobytes()
    meta = {"run": run.strftime("%Y-%m-%dT%H:%M:%SZ"), "nord": NORD, "ouest": OUEST,
            "pas_grille": PAS_GRILLE, "nb_lat": uv.shape[2], "nb_lon": uv.shape[3],
            "pas_temps": PAS_TEMPS, "nb_cartes": uv.shape[1],
            "uv": base64.b64encode(octets).decode()}

    # Route affichée à l'ouverture : départ à la prochaine heure ronde
    cotes = charger_cotes((DOSSIER_SITE / "cotes.geojson").read_text(encoding="utf-8"))
    t_dep = math.ceil((datetime.now(timezone.utc) - run).total_seconds() / 3600)
    route = calculer(*BREST, *FASTNET, Vent(meta), cotes, t_dep)
    route["run"] = meta["run"]
    print("Brest -> Fastnet :", route.get("erreur") or f"{route['duree']} h")

    sortie.mkdir(parents=True, exist_ok=True)
    (sortie / "vent.json").write_text(json.dumps(meta), encoding="utf-8")
    (sortie / "route.json").write_text(json.dumps(route, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1] if len(sys.argv) > 1 else "donnees"))
