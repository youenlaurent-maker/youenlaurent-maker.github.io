"""Prépare les côtes du site (dossier cotes/), à partir d'OpenStreetMap. À lancer une seule fois.

  cotes/europe.json   côtes détaillées (à 50 m près environ), même zone que le vent détaillé
  cotes/L_C.json      un fichier par carreau de 30°, à 100 m près environ

Les côtes d'OpenStreetMap sont lues dans les fichiers publics d'Overture Maps, sur Amazon. Il y a 31 Go à lire :
compter une dizaine de minutes avec une très bonne connexion, et 16 Go de mémoire.
Dépendances : numpy, shapely, pyarrow.
"""
import sys
from multiprocessing import Pool
from pathlib import Path

import numpy as np
import pyarrow.compute as pc
import pyarrow.dataset as ds
import pyarrow.parquet as pq
import shapely
from pyarrow import fs

# Overture ne garde que ses dernières versions : voir https://docs.overturemaps.org/release/latest/
VERSION = sys.argv[1] if len(sys.argv) > 1 else "2026-12-16.0"
SOURCE = f"overturemaps-us-west-2/release/{VERSION}/theme=base/type=land/"
SORTIE = Path(__file__).resolve().parent.parent / "cotes"
COPIE = Path("terres.parquet")       # copie de travail, à effacer ensuite


def telecharger(connexion=None):
    """Garde les terres et les îles de plus de 0,0005° de large (environ 50 m)."""
    connexion = connexion or fs.S3FileSystem(anonymous=True, region="us-west-2")
    largeur = pc.field("bbox", "xmax") - pc.field("bbox", "xmin")
    terres = pc.field("class").isin(["land", "island", "islet"]) & (largeur > 0.0005)
    table = ds.dataset(SOURCE, filesystem=connexion, format="parquet").to_table(
        columns=["geometry", "bbox"], filter=terres)
    pq.write_table(table, COPIE)


def preparer(nom, ouest, sud, est, nord, tolerance, surface_min, precision):
    """Assemble les terres d'une zone, enlève les détails trop petits et écrit le fichier.

    tolerance, precision : en degrés ; surface_min : plus petite île gardée, en m²
    """
    cadre = ((pc.field("bbox", "xmin") < est) & (pc.field("bbox", "xmax") > ouest)
             & (pc.field("bbox", "ymin") < nord) & (pc.field("bbox", "ymax") > sud))
    table = ds.dataset(COPIE).to_table(columns=["geometry"], filter=cadre)
    formes = shapely.from_wkb(table["geometry"].to_numpy())
    formes = formes[np.isin(shapely.get_type_id(formes), (3, 6))]                 # polygones seulement
    formes = shapely.intersection(shapely.make_valid(formes), shapely.box(ouest, sud, est, nord))
    iles = shapely.get_parts(shapely.union_all(formes))
    iles = iles[shapely.get_type_id(iles) == 3]
    surfaces = shapely.area(iles) * 111320 ** 2 * np.cos(np.radians(shapely.get_y(shapely.centroid(iles))))
    iles = shapely.make_valid(shapely.simplify(iles[surfaces > surface_min], tolerance))
    terre = shapely.make_valid(shapely.set_precision(shapely.union_all(iles), precision))
    terre = shapely.MultiPolygon([p for p in shapely.get_parts(terre) if p.geom_type == "Polygon"])
    (SORTIE / f"{nom}.json").write_text(shapely.to_geojson(terre).replace(" ", ""))
    print(nom, shapely.get_num_coordinates(terre), "sommets", flush=True)


if __name__ == "__main__":
    if not COPIE.exists():
        telecharger()
    SORTIE.mkdir(exist_ok=True)
    zones = [("europe", -21, 34, 11, 61, 0.0005, 2000, 1e-4)]
    for ligne in range(5):
        for colonne in range(12):
            nord, ouest = 90 - 30 * ligne, 30 * colonne
            if ouest >= 180:
                ouest -= 360
            zones.append((f"{ligne}_{colonne}", ouest, nord - 30, ouest + 30, nord, 0.001, 20000, 1e-4))
    with Pool(2, maxtasksperchild=1) as equipe:      # deux à la fois, pour ne pas saturer la mémoire
        equipe.starmap(preparer, zones, chunksize=1)
