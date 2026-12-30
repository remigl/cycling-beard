# Corriger le nom d'une étape

Dans le dossier Google Drive de l'étape, ouvre le Google Doc **notes**.
Ajoute ou modifie au début du document (une ligne par champ) :

```text
Départ : Nantes
Arrivée : Saint-Nazaire
```

Les deux champs sont indépendants et facultatifs. Laisse vide le champ pour
lequel tu veux conserver la détection automatique. Pour annuler une correction,
efface le nom après les deux-points (ou supprime la ligne). Les notes existantes
n'ont pas besoin d'être réécrites : tu peux ajouter ces deux lignes à la fin.

À la prochaine synchronisation, les noms renseignés remplacent les noms déduits
du GPX pour l'affichage, y compris le titre de l'étape. Les autres noms restent
automatiques. Ni les coordonnées, ni le GPX, ni le nom du dossier, ni l'URL de
l'étape ne changent. La modification du Google Doc est déjà prise en compte
par le cache incrémental ; inutile de lancer une resynchronisation complète.

Les nouveaux documents de notes contiennent les champs vides dès leur création.
