"""Hent Avel : le routeur, version site web.

C'est la méthode de `router_cotes` (notebook de l'étape 3), avec trois différences :
  - le code utilise des tableaux numpy : chaque ligne traite toute la flotte d'un coup,
    au lieu d'une boucle bateau par bateau. C'est beaucoup plus rapide ;
  - le tri (`elaguer`) garde un bateau par petite case de mer, et non plus par secteur
    autour du départ. Avec les secteurs, une route qui contourne la Bretagne
    (La Rochelle -> Cherbourg) n'arrivait jamais ;
  - les distances et les caps sont calculés sur une sphère, pour traverser les océans.

Ce fichier sert à deux endroits :
  - dans le navigateur du visiteur (calcul.js le charge avec Pyodide) ;
  - sur GitHub, par le robot qui prépare la route affichée à l'ouverture.
"""
import json

import numpy as np
import shapely
from shapely.geometry import shape

# ----------------------------------------------------------------------
# Polaires : v[i][k] = vitesse en nœuds à twa[i] degrés du vent, pour tws[k] nœuds de vent
# ----------------------------------------------------------------------
POLAIRE_DEFAUT = {                # la polaire inventée à l'étape 3
    "twa": [0, 30, 40, 60, 90, 120, 150, 180],
    "tws": [0, 6, 12, 20, 30],
    "v": [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 3.8, 6.0, 6.8, 6.6], [0, 4.8, 7.2, 8.2, 8.0],
          [0, 5.2, 7.8, 9.0, 9.2], [0, 4.9, 7.6, 9.4, 10.0], [0, 3.9, 6.5, 8.6, 9.6], [0, 3.2, 5.5, 7.6, 8.8]],
}


class Polaire:
    """Vitesse du bateau selon l'angle et la force du vent.

    Le tableau de départ est recalculé une fois pour toutes sur une grille fine (1° et 0,5 nœud),
    ce qui permet ensuite de lire la vitesse de milliers de bateaux d'un coup.
    Au-delà du vent le plus fort du tableau, on garde les vitesses de ce vent.
    """

    def __init__(self, donnees: dict, pourcentage: float = 100):
        twa, tws = [0.0, *donnees["twa"]], [0.0, *donnees["tws"]]
        v = np.zeros((len(twa), len(tws)))               # sans vent, ou face au vent : vitesse nulle
        v[1:, 1:] = donnees["v"]
        if twa[1] == 0:                                  # le tableau contient déjà 0° ou 0 nœud
            twa, v = twa[1:], v[1:]
        if tws[1] == 0:
            tws, v = tws[1:], v[:, 1:]
        angles = np.arange(181)
        en_angle = np.array([np.interp(angles, twa, colonne) for colonne in v.T])        # (tws, 181)
        forces = np.arange(0, 2 * tws[-1] + 1) / 2
        self.table = np.array([np.interp(forces, tws, en_angle[:, a]) for a in angles]) * pourcentage / 100
        self.max = float(self.table.max())

    def vitesse(self, twa, force):
        """Vitesse en nœuds pour un TWA entre 0 et 180° et une force de vent en nœuds."""
        f = np.clip(force * 2, 0, self.table.shape[1] - 1)
        i = np.clip(twa.astype(int), 0, 179)
        k = np.clip(f.astype(int), 0, self.table.shape[1] - 2)
        x, y, t = twa - i, f - k, self.table
        return ((1 - x) * ((1 - y) * t[i, k] + y * t[i, k + 1])
                + x * ((1 - y) * t[i + 1, k] + y * t[i + 1, k + 1]))


CAPS = np.arange(0, 360, 10)      # caps essayés par chaque bateau, en degrés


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
    """Distance en milles sur la sphère (formule de haversine), valable à l'échelle d'un océan."""
    a, b = np.radians(lat1), np.radians(lat2)
    h = np.sin((b - a) / 2) ** 2 + np.cos(a) * np.cos(b) * np.sin(np.radians(lon2 - lon1) / 2) ** 2
    return 2 * 3440.065 * np.arcsin(np.sqrt(h))        # 3440 milles = rayon de la Terre


def cap_vers(lat1, lon1, lat2, lon2):
    """Cap de départ, en degrés, de la route la plus courte sur la sphère du point 1 au point 2."""
    a, b, d = np.radians(lat1), np.radians(lat2), np.radians(lon2 - lon1)
    return np.degrees(np.arctan2(np.sin(d) * np.cos(b),
                                 np.cos(a) * np.sin(b) - np.sin(a) * np.cos(b) * np.cos(d))) % 360


def zone_utile(lat1, lon1, lat2, lon2):
    """Limites (nord, sud, ouest, est) à charger autour d'un trajet : la route directe, plus une marge.

    La marge est large, car la meilleure route fait souvent un détour pour trouver le vent.
    """
    a, b = [np.array([np.cos(np.radians(la)) * np.cos(np.radians(lo)),
                      np.cos(np.radians(la)) * np.sin(np.radians(lo)), np.sin(np.radians(la))])
            for la, lo in ((lat1, lon1), (lat2, lon2))]
    points = np.linspace(a, b, 50)                      # corde entre les deux points, ramenée à la surface
    lats = np.degrees(np.arcsin(points[:, 2] / np.linalg.norm(points, axis=1)))
    marge = float(np.clip(distance(lat1, lon1, lat2, lon2) / 60 * 0.2, 8, 15))
    return (float(lats.max()) + marge, float(lats.min()) - marge,
            min(lon1, lon2) - marge, max(lon1, lon2) + marge)


# ----------------------------------------------------------------------
# Le vent
# ----------------------------------------------------------------------
class Vent:
    """Prévision de vent sur une grille régulière.

    meta   : limites nord et ouest, pas de la grille (degrés), nombre de lignes et de colonnes,
             heures des cartes. Les longitudes peuvent dépasser 180 : 190 veut dire 170° ouest.
    octets : entiers sur 2 octets : toutes les cartes de u, puis celles de v (dixièmes de m/s),
             puis celles de la hauteur des vagues (dixièmes de mètre, 0 = pas de donnée,
             négatif = point à terre, hauteur prolongée depuis la mer pour le calcul près des côtes,
             -1 = point à terre sans donnée)
    """

    def __init__(self, meta: dict, octets):
        self.nord, self.ouest, self.pas = meta["nord"], meta["ouest"], meta["pas"]
        self.ni, self.nj = meta["nb_lat"], meta["nb_lon"]
        self.sud = self.nord - (self.ni - 1) * self.pas
        self.est = self.ouest + (self.nj - 1) * self.pas
        self.heures = np.array(meta["heures"], float)
        self.t_max = float(self.heures[-1])               # dernière heure connue
        cartes = np.frombuffer(octets, dtype="<i2").reshape(3, len(self.heures), self.ni, self.nj)
        self.u, self.v, self.h = cartes.astype("f4") / 10         # m/s, m/s, m
        self.h = np.where(cartes[2] == -1, 0, np.abs(self.h))

    def dans_zone(self, lat, lon):
        return ((self.sud <= lat) & (lat < self.nord) & (np.abs(lat) < 80)
                & (self.ouest <= lon) & (lon < self.est))

    def lire(self, tableaux, lat, lon, t):
        """Valeur de chaque tableau (self.u, self.v ou self.h) aux points donnés, à t heures."""
        k = min(int(np.searchsorted(self.heures, t, side="right")) - 1, len(self.heures) - 2)   # carte juste avant t
        w = (t - self.heures[k]) / (self.heures[k + 1] - self.heures[k])      # 0 = carte k, 1 = carte k+1
        y = (self.nord - np.asarray(lat, float)) / self.pas   # les lignes vont du nord au sud
        x = (np.asarray(lon, float) - self.ouest) / self.pas
        i = np.clip(np.floor(y).astype(int), 0, self.ni - 2)
        j = np.clip(np.floor(x).astype(int), 0, self.nj - 2)
        y, x = y - i, x - j

        def interpoler(c):
            def coins(carte):                             # interpolation entre les 4 coins de la case
                return ((1 - y) * (1 - x) * carte[i, j] + (1 - y) * x * carte[i, j + 1]
                        + y * (1 - x) * carte[i + 1, j] + y * x * carte[i + 1, j + 1])
            return (1 - w) * coins(c[k]) + w * coins(c[k + 1])     # puis entre les deux heures

        return [interpoler(c) for c in tableaux]

    def en(self, lat, lon, t):
        """(direction d'où vient le vent en degrés, force en nœuds) aux points donnés, à t heures."""
        u, v = self.lire((self.u, self.v), lat, lon, t)
        return (180 + np.degrees(np.arctan2(u, v))) % 360, np.hypot(u, v) * 1.943844

    def permis(self, lat, lon, t, vent_max, vagues_max):
        """True là où le vent (nœuds) et les vagues (mètres) restent sous les limites. None = pas de limite."""
        u, v, h = self.lire((self.u, self.v, self.h), lat, lon, min(t, self.t_max))
        ok = np.ones(np.shape(u), bool)
        if vent_max is not None:
            ok &= np.hypot(u, v) * 1.943844 <= vent_max
        if vagues_max is not None:
            ok &= h <= vagues_max
        return ok


# ----------------------------------------------------------------------
# Les côtes
# ----------------------------------------------------------------------
def charger_cotes(morceaux: list):
    """Assemble des morceaux de terre et prépare la forme pour des tests rapides.

    morceaux : liste de (texte GeoJSON, décalage en longitude : -360, 0 ou 360)
    """
    formes = []
    for texte, decalage in morceaux:
        forme = shape(json.loads(texte))
        if decalage:
            forme = shapely.transform(forme, lambda c: c + [decalage, 0])
        formes.append(forme)
    terre = formes[0] if len(formes) == 1 else shapely.union_all(formes)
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
def elaguer(lat0, lon0, lat1, lon1, lat2, lon2, visitees, taille, cotes):
    """Numéros des bateaux gardés : un seul par case de mer, et seulement dans les cases nouvelles.

    lat0, lon0 : départ de la course ; 1 = position avant le pas ; 2 = position après
    visitees   : cases déjà atteintes aux heures précédentes (tableau True / False, mis à jour ici).
                 Y revenir plus tard ne sert à rien : un autre bateau y était avant.
    taille     : côté d'une case, en milles
    Dans une case, on garde le bateau le plus loin du départ. Tester la terre coûte cher :
    on ne teste que les gagnants, et si l'un d'eux la touche, on essaie le suivant de sa case.
    """
    dist = distance(lat0, lon0, lat2, lon2)
    # Numéro de case. Le cosinus garde des cases de même largeur en milles à toutes les latitudes.
    # Les numéros négatifs comptent depuis la fin du tableau, qui est assez grand pour ça.
    ligne = np.floor((lat2 - lat0) * 60 / taille).astype(int)
    lat_ligne = lat0 + (ligne + 0.5) * taille / 60
    colonne = np.floor((lon2 - lon0) * 60 * np.cos(np.radians(lat_ligne)) / taille).astype(int)
    case = ligne * visitees.shape[1] + colonne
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


def router(lat_dep, lon_dep, lat_arr, lon_arr, vent, polaire, cotes=None, t_dep=0.0, dt=1.0,
           taille=1.8, penalite=1 / 6, progression=None, vent_max=None, vagues_max=None, rayon=None):
    """Route la plus rapide entre deux points.

    t_dep       : heure de départ, en heures depuis le début de la prévision
    dt          : pas de temps, en heures ; taille : côté des cases du tri, en milles
    penalite    : temps perdu par virement ou empannage, en heures
    progression : fonction appelée à chaque pas avec le nombre d'heures déjà calculées
    vent_max, vagues_max : limites à ne pas dépasser, en nœuds et en mètres (None = pas de limite).
                  Un bateau bloqué par le mauvais temps attend sur place ; s'il est rattrapé, il est éliminé.
    rayon       : les bateaux plus loin du départ que cette distance (milles) sont abandonnés (None = pas de limite)
    Sortie      : (route_lat, route_lon, duree, isochrones), avec duree = None si l'arrivée
                  n'est pas atteinte avant la fin de la prévision
    """
    lat, lon, am = np.array([lat_dep]), np.array([lon_dep]), np.array([0])
    historique = [(lat, lon, None)]
    # Tableau des cases déjà visitées, deux fois plus grand que la zone ou le rayon (départ au milieu)
    visitees = np.zeros([int(2 * min(60 * (cote + 1), (rayon or np.inf) + 60) / taille) for cote in
                         (vent.nord - vent.sud, vent.est - vent.ouest)], bool)
    limites = vent_max is not None or vagues_max is not None
    retenus = np.array([False])                # bateaux près de l'arrivée, mais où le temps est trop mauvais
    duree, gagnant = None, None
    n = 0
    while duree is None and t_dep + (n + 1) * dt <= vent.t_max + 1e-9:
        # --- 1. Chaque bateau encore dans la zone essaie tous les caps ---
        dedans = vent.dans_zone(lat, lon)
        if rayon is not None:
            dedans &= distance(lat_dep, lon_dep, lat, lon) < rayon
        actifs = np.flatnonzero(dedans)
        if len(actifs) == 0:
            break
        dir_vent, force = vent.en(lat[actifs], lon[actifs], t_dep + n * dt)
        dir_vent, force = dir_vent[:, None], force[:, None]      # une ligne par bateau, une colonne par cap
        am2 = amure(CAPS, dir_vent)
        temps = np.where(manoeuvre(am2, am[actifs][:, None]), dt - penalite, dt)
        d = polaire.vitesse(calcul_twa(CAPS, dir_vent), force) * temps
        la, lo = lat[actifs][:, None], lon[actifs][:, None]
        lat2 = (la + d / 60 * np.cos(np.radians(CAPS))).ravel()
        lon2 = (lo + d / (60 * np.cos(np.radians(la))) * np.sin(np.radians(CAPS))).ravel()
        parents = np.repeat(actifs, len(CAPS))

        am2 = am2.ravel()
        attente = np.array([], dtype=int)       # bateaux qui restent sur place pendant ce pas
        if limites:                             # on enlève les positions où le temps serait trop mauvais
            t = t_dep + (n + 1) * dt
            ok = vent.permis(lat2, lon2, t, vent_max, vagues_max)
            retenus[parents[~ok]] = True
            lat2, lon2, am2, parents = lat2[ok], lon2[ok], am2[ok], parents[ok]

        # --- 2. On ne garde que les meilleurs ---
        g = elaguer(lat_dep, lon_dep, lat[parents], lon[parents], lat2, lon2, visitees, taille, cotes)
        if limites:
            attente = np.flatnonzero((retenus | (len(g) == 0)) & vent.permis(lat, lon, t, vent_max, vagues_max))
        elif len(g) == 0:                       # calme plat : toute la flotte attend le vent sur place
            attente = np.arange(len(lat))
        if len(g) + len(attente) == 0:          # le mauvais temps a rattrapé tout le monde
            break
        lat, lon, am = (np.concatenate([apres[g], avant[attente]])
                        for apres, avant in ((lat2, lat), (lon2, lon), (am2, am)))
        historique.append((lat, lon, np.concatenate([parents[g], attente])))
        n += 1
        if progression is not None:
            progression(n * dt)

        # --- 3. L'un d'eux peut-il finir en ligne droite pendant le pas suivant ? ---
        dir_vent, force = vent.en(lat, lon, min(t_dep + n * dt, vent.t_max))
        cap = cap_vers(lat, lon, lat_arr, lon_arr)
        v = polaire.vitesse(calcul_twa(cap, dir_vent), force)
        with np.errstate(divide="ignore"):
            t_fin = np.where(v > 0, distance(lat, lon, lat_arr, lon_arr) / v, np.inf)
        t_fin = t_fin + np.where(manoeuvre(amure(cap, dir_vent), am), penalite, 0)
        t_fin[~vent.dans_zone(lat, lon)] = np.inf
        retenus = np.zeros(len(lat), bool)
        if limites and not vent.permis(lat_arr, lon_arr, t_dep + (n + 1) * dt, vent_max, vagues_max):
            retenus = t_fin <= dt               # il faut attendre avant d'entrer
            continue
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
def calculer(lat_dep, lon_dep, lat_arr, lon_arr, vent, polaire, cotes, t_dep, progression=None,
             vent_max=None, vagues_max=None) -> dict:
    """Vérifie les points, lance le routage et renvoie un résultat prêt pour la page.

    Sortie : {"erreur": message, "agrandir": True s'il vaut la peine d'essayer une zone plus grande,
              "prevision_courte": True si une prévision plus longue pourrait suffire}
             ou {"duree": h, "distance": milles, "vent_max": nœuds, "vagues_max": mètres, "points": [...], "isochrones": [...],
                 "agrandir": True si la route passe près du bord de la zone chargée}
    """
    for nom, la, lo in [("départ", lat_dep, lon_dep), ("arrivée", lat_arr, lon_arr)]:
        if not vent.dans_zone(la, lo):
            return {"erreur": f"Le point de {nom} est trop près d'un pôle.", "agrandir": False}
        if shapely.intersects_xy(cotes, lo, la):
            return {"erreur": f"Le point de {nom} est à terre. Déplace-le un peu vers le large.", "agrandir": False}
    directe = float(distance(lat_dep, lon_dep, lat_arr, lon_arr))
    if directe < 1:
        return {"erreur": "Le départ et l'arrivée sont presque au même endroit.", "agrandir": False}

    limites = vent_max is not None or vagues_max is not None
    if limites and not vent.permis(lat_dep, lon_dep, t_dep, vent_max, vagues_max):
        return {"erreur": "Au départ, le vent ou les vagues dépassent déjà ta limite. Essaie une autre heure de départ.",
                "agrandir": False}

    # Petites cases = route plus précise ; sur une longue route, des cases plus grandes gardent un calcul rapide.
    # Un bateau très rapide couvre aussi plus de mer à chaque heure.
    rapide = max(1, polaire.max / 15)
    normal = 1.0, float(np.clip(directe / 600, 1, 3) * rapide), None
    # En une heure, un bateau ferait des lignes droites trop longues pour passer un goulet ou suivre une côte
    # découpée. Sur un trajet court, on avance donc par quarts d'heure, avec des cases plus petites.
    # Sur un trajet moyen, on ne le fait que si le calcul normal ne trouve pas de passage, car c'est plus long.
    if directe < 100:
        essais = [(0.25, 0.4 * rapide, 4 * directe + 100), normal]
    elif directe < 600:
        essais = [normal, (0.25, 0.5 * rapide, 4 * directe + 100)]
    else:
        essais = [normal]
    manque_place = False           # True si la flotte s'est arrêtée avant la fin de la prévision
    for dt, taille, rayon in essais:
        r_lat, r_lon, duree, iso = router(lat_dep, lon_dep, lat_arr, lon_arr, vent, polaire, cotes, t_dep, dt,
                                          taille, progression=progression, vent_max=vent_max,
                                          vagues_max=vagues_max, rayon=rayon)
        if duree is not None:
            break
        if rayon is None:
            manque_place = t_dep + len(iso) * dt < vent.t_max
    if duree is None:
        return {"erreur": "Aucune route ne respecte tes limites de vent et de vagues. "
                          "Essaie une autre heure de départ ou des limites plus hautes." if limites else
                          "Pas d'arrivée possible avant la fin de la prévision (16 jours). "
                          "Essaie un départ plus tôt, une route plus courte, ou des points un peu plus au large.",
                "agrandir": manque_place, "prevision_courte": True}

    # Pour chaque point de la route : heure, vent, et cap / vitesse jusqu'au point suivant
    points, total = [], 0.0
    heures = [k * dt for k in range(len(r_lat) - 1)] + [duree]
    for k, h in enumerate(heures):
        dir_vent, force = vent.en(r_lat[k], r_lon[k], min(t_dep + h, vent.t_max))
        [vagues] = vent.lire([vent.h], r_lat[k], r_lon[k], min(t_dep + h, vent.t_max))
        p = {"h": round(h, 3), "lat": round(r_lat[k], 4), "lon": round(r_lon[k], 4),
             "vent_dir": round(float(dir_vent)) % 360, "vent_force": round(float(force), 1),
             "vagues": round(float(vagues), 1)}
        if k < len(heures) - 1:
            d = float(distance(r_lat[k], r_lon[k], r_lat[k + 1], r_lon[k + 1]))
            total += d
            p["vitesse"] = round(d / (heures[k + 1] - h), 1) if heures[k + 1] > h else 0
            p["cap"] = round(float(cap_vers(r_lat[k], r_lon[k], r_lat[k + 1], r_lon[k + 1]))) % 360
        points.append(p)

    # Isochrones : toutes les 1, 6, 12 ou 24 h selon la durée, et 400 points au plus chacune
    ecart = 1 if duree < 12 else 6 if duree < 96 else 12 if duree < 192 else 24
    isochrones = []
    for la, lo in iso[int(ecart / dt)::int(ecart / dt)]:
        saut = len(la) // 400 + 1
        isochrones.append([[round(float(a), 3), round(float(b), 3)] for a, b in zip(la[::saut], lo[::saut])])
    bord = (max(r_lat) > vent.nord - 1 or min(r_lat) < vent.sud + 1
            or max(r_lon) > vent.est - 1 or min(r_lon) < vent.ouest + 1)
    return {"duree": round(duree, 3), "distance": round(total, 1), "t_dep": t_dep, "ecart": ecart,
            "vent_max": max(p["vent_force"] for p in points), "vagues_max": max(p["vagues"] for p in points),
            "points": points, "isochrones": isochrones, "agrandir": bool(bord)}
