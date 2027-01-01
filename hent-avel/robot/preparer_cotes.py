"""Prépare les côtes du site (dossier cotes/), à partir de Natural Earth. À lancer une seule fois.

  cotes/europe.json   côtes détaillées, même zone que le vent détaillé
  cotes/L_C.json      un fichier par carreau de 30°, légèrement simplifié
"""
import json
import urllib.request
from pathlib import Path

import shapely
from shapely.geometry import box, shape

SOURCE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/"
SORTIE = Path(__file__).resolve().parent.parent / "cotes"


def terre(ouest, sud, est, nord, precision):
    cadre = box(ouest, sud, est, nord)
    morceaux = [f.intersection(cadre) for f in formes if f.intersects(cadre)]
    union = shapely.union_all([m for m in morceaux if m.area > 0])
    return shapely.make_valid(shapely.set_precision(union, precision))


formes = []
for fichier in ("ne_10m_land", "ne_10m_minor_islands"):
    with urllib.request.urlopen(SOURCE + fichier + ".geojson") as reponse:
        for element in json.load(reponse)["features"]:
            formes += shapely.get_parts(shapely.make_valid(shape(element["geometry"]))).tolist()

SORTIE.mkdir(exist_ok=True)
(SORTIE / "europe.json").write_text(shapely.to_geojson(terre(-21, 34, 11, 61, 1e-4)))
formes = [shapely.make_valid(f.simplify(0.003)) for f in formes]
for ligne in range(5):
    for colonne in range(12):
        nord, ouest = 90 - 30 * ligne, 30 * colonne
        if ouest >= 180:
            ouest -= 360
        (SORTIE / f"{ligne}_{colonne}.json").write_text(shapely.to_geojson(terre(ouest, nord - 30, ouest + 30, nord, 1e-3)))
