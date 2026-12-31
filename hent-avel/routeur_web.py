"""Hent Avel : le routeur, version site web.

C'est la méthode de `router_cotes` (notebook de l'étape 3), avec deux différences :
  - le code utilise des tableaux numpy : chaque ligne traite toute la flotte d'un coup,
    au lieu d'une boucle bateau par bateau. C'est beaucoup plus rapide ;
  - le tri (`elaguer`) garde un bateau par petite case de mer, et non plus par secteur
    autour du départ. Avec les secteurs, une route qui contourne la Bretagne
    (La Rochelle -> Cherbourg) n'arrivait jamais.

Ce fichier sert à deux endroits :
  - dans le navigateur du visiteur (calcul.js le charge avec Pyodide) ;
  - sur GitHub, par le robot qui prépare la route affichée à l'ouverture.
"""
import base64
import json

import numpy as np
import shapely
from shapely.geometry import shape

# ----------------------------------------------------------------------
# Polaire (inventée) : POLAIRE[i][k] = vitesse en nœuds, pour TWS[i] nœuds de vent à TWA[k] degrés
# ----------------------------------------------------------------------
TWA = np.array([0, 30, 40, 60, 90, 120, 150, 180])
TWS = np.array([0, 6, 12, 20, 30])
POLAIRE = np.array([
    [0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
    [0, 0, 3.8, 4.8, 5.2, 4.9, 3.9, 3.2],
    [0, 0, 6.0, 7.2, 7.8, 7.6, 6.5, 5.5],
    [0, 0, 6.8, 8.2, 9.0, 9.4, 8.6, 7.6],
    [0, 0, 6.6, 8.0, 9.2, 10.0, 9.6, 8.8],
])
CAPS = np.arange(0, 360, 10)      # caps essayés par chaque bateau, en degrés


def vitesse_tws(twa, force):
    """Vitesse du bateau (nœuds) pour un TWA entre 0 et 180° et une force de vent en nœuds."""
    twa, force = np.broadcast_arrays(np.asarray(twa, float), np.asarray(force, float))
    # Une ligne par force de vent de la polaire : vitesse à cet angle
    lignes = np.array([np.interp(twa, TWA, ligne) for ligne in POLAIRE])
    # Puis interpolation entre les deux forces qui encadrent le vent réel
    f = np.clip(force, TWS[0], TWS[-1])
    i = np.clip(np.searchsorted(TWS, f, side="right") - 1, 0, len(TWS) - 2)
    w = (f - TWS[i]) / (TWS[i + 1] - TWS[i])
    bas = np.take_along_axis(lignes, i[None], axis=0)[0]
    haut = np.take_along_axis(lignes, (i + 1)[None], axis=0)[0]
    return (1 - w) * bas + w * haut


def calcul_twa(cap, dir_vent):
    """Angle au vent, entre 0 et 180°."""
    a = np.abs(cap % 360 - dir_vent % 360)
    return np.where(a > 180, 360 - a, a)


def amure(cap, dir_vent):
    """1 = tribord amures, -1 = bâbord amures, 0 = vent dans l'axe."""
    a = (dir_vent - cap) % 360
    return np.where((a == 0) | (a == 180), 0, np.where(a < 180, 1, -1))


def manoeuvre(am, am_parent):
    """True si on passe d'une amure à l'autre (virement ou empannage)."""
    return am * am_parent == -1


def distance(lat1, lon1, lat2, lon2):
    """Distance en milles (terre plate, suffisant à cette échelle)."""
    c = np.cos(np.radians((lat1 + lat2) / 2))
    return np.hypot((lat2 - lat1) * 60, (lon2 - lon1) * 60 * c)


def cap_vers(lat1, lon1, lat2, lon2):
    """Cap en degrés pour aller en ligne droite du point 1 au point 2."""
    c = np.cos(np.radians((lat1 + lat2) / 2))
    return np.degrees(np.arctan2((lon2 - lon1) * c, lat2 - lat1)) % 360


# ----------------------------------------------------------------------
# Le vent
# ----------------------------------------------------------------------
class Vent:
    """Prévision de vent sur une grille régulière.

    meta : dictionnaire lu dans vent.json : limites de la zone, pas, heures, et "uv", le vent
           lui-même (entiers sur 2 octets en cm/s, écrits en base64 pour tenir dans du texte :
           toutes les cartes de u, puis toutes les cartes de v)
    """

    def __init__(self, meta: dict):
        octets = base64.b64decode(meta["uv"])
        self.nord, self.ouest = meta["nord"], meta["ouest"]
        self.pas = meta["pas_grille"]
        self.nt, self.ni, self.nj = meta["nb_cartes"], meta["nb_lat"], meta["nb_lon"]
        self.sud = self.nord - (self.ni - 1) * self.pas
        self.est = self.ouest + (self.nj - 1) * self.pas
        self.pas_temps = meta["pas_temps"]
        self.t_max = (self.nt - 1) * self.pas_temps       # dernière heure connue
        cartes = np.frombuffer(octets, dtype="<i2").reshape(2, self.nt, self.ni, self.nj) / 100
        self.u, self.v = cartes[0], cartes[1]             # m/s

    def dans_zone(self, lat, lon):
        return (self.sud <= lat) & (lat < self.nord) & (self.ouest <= lon) & (lon < self.est)

    def en(self, lat, lon, t):
        """(direction d'où vient le vent en degrés, force en nœuds) aux points donnés, à t heures."""
        k = min(int(t // self.pas_temps), self.nt - 2)    # carte juste avant t
        w = t / self.pas_temps - k                        # 0 = carte k, 1 = carte k+1
        y = (self.nord - np.asarray(lat, float)) / self.pas   # les lignes vont du nord au sud
        x = (np.asarray(lon, float) - self.ouest) / self.pas
        i = np.clip(np.floor(y).astype(int), 0, self.ni - 2)
        j = np.clip(np.floor(x).astype(int), 0, self.nj - 2)
        y, x = y - i, x - j

        def lire(c):
            carte = (1 - w) * c[k] + w * c[k + 1]         # interpolation dans le temps
            return ((1 - y) * (1 - x) * carte[i, j] + (1 - y) * x * carte[i, j + 1]
                    + y * (1 - x) * carte[i + 1, j] + y * x * carte[i + 1, j + 1])

        u, v = lire(self.u), lire(self.v)
        return (180 + np.degrees(np.arctan2(u, v))) % 360, np.hypot(u, v) * 1.943844


# ----------------------------------------------------------------------
# Les côtes
# ----------------------------------------------------------------------
def charger_cotes(texte: str):
    """Lit cotes.geojson et prépare la forme pour des tests rapides."""
    terre = shape(json.loads(texte))
    shapely.prepare(terre)
    return terre


def traverse_terre(cotes, lat1, lon1, lat2, lon2):
    """True pour chaque segment qui touche la terre."""
    lat1, lon1, lat2, lon2 = np.broadcast_arrays(lat1, lon1, lat2, lon2)
    # shapely raisonne en (longitude, latitude)
    extremites = np.stack([np.stack([lon1, lat1], -1), np.stack([lon2, lat2], -1)], -2)
    return shapely.intersects(cotes, shapely.linestrings(extremites))


# ----------------------------------------------------------------------
# Le routeur
# ----------------------------------------------------------------------
CASE = 0.03      # taille d'une case du tri, en degrés de latitude (1,8 mille)


def elaguer(lat0, lon0, lat1, lon1, lat2, lon2, visitees, cotes):
    """Numéros des bateaux gardés : un seul par case de mer, et seulement dans les cases nouvelles.

    lat0, lon0 : départ de la course ; 1 = position avant le pas ; 2 = position après
    visitees   : cases déjà atteintes aux heures précédentes (tableau True / False, mis à jour ici).
                 Y revenir plus tard ne sert à rien : un autre bateau y était avant.
    Dans une case, on garde le bateau le plus loin du départ. Tester la terre coûte cher :
    on ne teste que les gagnants, et si l'un d'eux la touche, on essaie le suivant de sa case.
    """
    dn = (lat2 - lat0) * 60
    de = (lon2 - lon0) * 60 * np.cos(np.radians(lat0))
    dist = np.hypot(dn, de)
    # Numéro de case. Le modulo ramène dans la grille, assez grande pour ne jamais se recouvrir.
    n = len(visitees)
    ligne = np.floor(dn / 60 / CASE).astype(int) % n
    colonne = np.floor(de / 60 / CASE).astype(int) % n
    case = ligne * n + colonne
    bouge = (lat1 != lat2) | (lon1 != lon2)
    ordre = np.flatnonzero(bouge & ~visitees[ligne, colonne])
    ordre = ordre[np.lexsort((-dist[ordre], case[ordre]))]   # par case, puis du plus loin au plus près
    gardes = [np.array([], dtype=int)]
    while len(ordre):
        _, premiers = np.unique(case[ordre], return_index=True)
        gagnants = ordre[premiers]
        if cotes is None:
            touche = np.zeros(len(gagnants), bool)
        else:
            touche = traverse_terre(cotes, lat1[gagnants], lon1[gagnants], lat2[gagnants], lon2[gagnants])
        gardes.append(gagnants[~touche])
        # On continue seulement dans les cases qui n'ont pas encore de gagnant valable
        reste = np.ones(len(ordre), bool)
        reste[premiers] = False
        ordre = ordre[reste & np.isin(case[ordre], case[gagnants[touche]])]
    g = np.concatenate(gardes)
    visitees[ligne[g], colonne[g]] = True
    return g


def router(lat_dep, lon_dep, lat_arr, lon_arr, vent, cotes=None, t_dep=0.0, dt=1.0,
           penalite=1 / 6, progression=None):
    """Route la plus rapide entre deux points.

    t_dep       : heure de départ, en heures depuis le début de la prévision
    dt          : pas de temps, en heures
    penalite    : temps perdu par virement ou empannage, en heures
    progression : fonction appelée à chaque pas avec le nombre d'heures déjà calculées
    Sortie      : (route_lat, route_lon, duree, isochrones), avec duree = None si l'arrivée
                  n'est pas atteinte avant la fin de la prévision
    """
    lat, lon, am = np.array([lat_dep]), np.array([lon_dep]), np.array([0])
    historique = [(lat, lon, None)]
    # Tableau des cases déjà visitées : deux fois la taille de la zone, plus une marge
    cote_max = max(vent.nord - vent.sud, vent.est - vent.ouest)
    n_cases = int(2 * (cote_max + 2) / CASE)
    visitees = np.zeros((n_cases, n_cases), bool)
    duree, gagnant = None, None
    n = 0
    while duree is None and t_dep + (n + 1) * dt <= vent.t_max + 1e-9:
        # --- 1. Chaque bateau encore dans la zone essaie tous les caps ---
        actifs = np.flatnonzero(vent.dans_zone(lat, lon))
        if len(actifs) == 0:
            break
        dir_vent, force = vent.en(lat[actifs], lon[actifs], t_dep + n * dt)
        dir_vent, force = dir_vent[:, None], force[:, None]      # une ligne par bateau, une colonne par cap
        am2 = amure(CAPS, dir_vent)
        temps = np.where(manoeuvre(am2, am[actifs][:, None]), dt - penalite, dt)
        d = vitesse_tws(calcul_twa(CAPS, dir_vent), force) * temps
        la, lo = lat[actifs][:, None], lon[actifs][:, None]
        lat2 = (la + d / 60 * np.cos(np.radians(CAPS))).ravel()
        lon2 = (lo + d / (60 * np.cos(np.radians(la))) * np.sin(np.radians(CAPS))).ravel()
        parents = np.repeat(actifs, len(CAPS))

        # --- 2. On ne garde que les meilleurs ---
        g = elaguer(lat_dep, lon_dep, lat[parents], lon[parents], lat2, lon2, visitees, cotes)
        if len(g) == 0:
            break
        lat, lon, am = lat2[g], lon2[g], am2.ravel()[g]
        historique.append((lat, lon, parents[g]))
        n += 1
        if progression is not None:
            progression(n * dt)

        # --- 3. L'un d'eux peut-il finir en ligne droite pendant le pas suivant ? ---
        dir_vent, force = vent.en(lat, lon, min(t_dep + n * dt, vent.t_max))
        cap = cap_vers(lat, lon, lat_arr, lon_arr)
        v = vitesse_tws(calcul_twa(cap, dir_vent), force)
        with np.errstate(divide="ignore"):
            t_fin = np.where(v > 0, distance(lat, lon, lat_arr, lon_arr) / v, np.inf)
        t_fin = t_fin + np.where(manoeuvre(amure(cap, dir_vent), am), penalite, 0)
        t_fin[~vent.dans_zone(lat, lon)] = np.inf
        for j in np.argsort(t_fin, kind="stable"):
            if t_fin[j] > dt:
                break
            if cotes is None or not traverse_terre(cotes, lat[j], lon[j], lat_arr, lon_arr):
                duree, gagnant = n * dt + float(t_fin[j]), int(j)
                break

    isochrones = [(h[0], h[1]) for h in historique]
    if duree is None:
        return [], [], None, isochrones

    # --- Remontée de la route, de parent en parent ---
    route_lat, route_lon = [lat_arr], [lon_arr]
    for k in range(len(historique) - 1, 0, -1):
        route_lat.append(float(historique[k][0][gagnant]))
        route_lon.append(float(historique[k][1][gagnant]))
        gagnant = int(historique[k][2][gagnant])
    route_lat.append(lat_dep)
    route_lon.append(lon_dep)
    return route_lat[::-1], route_lon[::-1], duree, isochrones


# ----------------------------------------------------------------------
# Ce que la page appelle
# ----------------------------------------------------------------------
def calculer(lat_dep, lon_dep, lat_arr, lon_arr, vent, cotes, t_dep, progression=None) -> dict:
    """Vérifie les points, lance le routage et renvoie un résultat prêt pour la page.

    Sortie : {"erreur": message} ou {"duree": h, "distance": milles, "points": [...], "isochrones": [...]}
    """
    for nom, la, lo in [("départ", lat_dep, lon_dep), ("arrivée", lat_arr, lon_arr)]:
        if not vent.dans_zone(la, lo):
            return {"erreur": f"Le point de {nom} est en dehors de la zone de prévision."}
        if shapely.intersects_xy(cotes, lo, la):
            return {"erreur": f"Le point de {nom} est à terre. Déplace-le un peu vers le large."}
    if not 0 <= t_dep < vent.t_max:
        return {"erreur": "L'heure de départ est en dehors de la prévision."}
    if distance(lat_dep, lon_dep, lat_arr, lon_arr) < 1:
        return {"erreur": "Le départ et l'arrivée sont presque au même endroit."}

    r_lat, r_lon, duree, iso = router(lat_dep, lon_dep, lat_arr, lon_arr, vent, cotes, t_dep,
                                      progression=progression)
    if duree is None:
        return {"erreur": "Pas d'arrivée possible avant la fin de la prévision. "
                          "Essaie un départ plus tôt ou une route plus courte."}

    # Pour chaque point de la route : heure, vent, et cap / vitesse jusqu'au point suivant
    points, total = [], 0.0
    heures = [float(k) for k in range(len(r_lat) - 1)] + [duree]
    for k, h in enumerate(heures):
        dir_vent, force = vent.en(r_lat[k], r_lon[k], min(t_dep + h, vent.t_max))
        p = {"h": round(h, 3), "lat": round(r_lat[k], 5), "lon": round(r_lon[k], 5),
             "vent_dir": round(float(dir_vent)) % 360, "vent_force": round(float(force), 1)}
        if k < len(heures) - 1:
            d = float(distance(r_lat[k], r_lon[k], r_lat[k + 1], r_lon[k + 1]))
            total += d
            p["vitesse"] = round(d / (heures[k + 1] - h), 1) if heures[k + 1] > h else 0
            p["cap"] = round(float(cap_vers(r_lat[k], r_lon[k], r_lat[k + 1], r_lon[k + 1]))) % 360
        points.append(p)
    # Isochrones toutes les 6 h, réduites à 500 points au plus pour un dessin fluide
    isochrones = []
    for la, lo in iso[6::6]:
        saut = len(la) // 500 + 1
        isochrones.append([[round(float(a), 3), round(float(b), 3)] for a, b in zip(la[::saut], lo[::saut])])
    return {"duree": round(duree, 3), "distance": round(total, 1), "t_dep": t_dep,
            "points": points, "isochrones": isochrones}
