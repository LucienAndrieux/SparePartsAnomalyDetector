# Spare Parts Anomaly Detector

Dashboard de suivi des anomalies détectées sur des commandes de pièces détachées : champs obligatoires vides, dates incohérentes, statut (A à E) incohérent avec les dates, commentaire qui contredit la ligne.

## Architecture

```
Google Sheets ──► n8n : code + LLM (Groq) ──► Supabase ──► Dashboard (React + Express)
 commandes        contrôle des lignes,   table        consultation publique,
                  détection et           anomalies    résolution réservée
                  description des                     aux comptes connectés
                  anomalies
```

- **Google Sheets** contient les commandes de pièces détachées.
- **n8n** (workflow *Spare Parts Anomaly Detector*, chaque nuit à 23h) parcourt les lignes modifiées. Un nœud Code (*Detect Rules*) applique les règles exactes ; un LLM hébergé chez **Groq** n'analyse que les commentaires libres. Les anomalies sont enregistrées dans **Supabase** (table `anomalies`).
- **Le dashboard** est un frontend React (Vite) servi par un petit serveur **Express**, qui expose aussi l'API d'écriture. En production, il tourne comme service Windows (NSSM) derrière **Caddy**, qui gère le HTTPS.

### Sécurité

```
Navigateur ──lecture (clé anon)──────────────────────────────► Supabase
    │                                                              ▲
    └──POST /api/resolve-anomaly + jeton de session──► Express     │ écrit resolved,
                                                   (vérifie le     │ verification_status…
                                                    jeton, lit     │
                                                    _row_number)   │
                                                         │         │
                                          webhook + X-Verify-Secret│
                                                         ▼         │
                                     n8n « Verify Anomaly Resolution »
                                     (relit la ligne du Google Sheets et
                                      vérifie la règle de l'anomalie)
```

- **Lecture** : le navigateur utilise uniquement la clé anon. Les rôles `anon` et `authenticated` n'ont que le droit `SELECT`, et seulement sur les colonnes métier. Les colonnes techniques de n8n (`_row_number`, `_actual`) sont exclues par des `GRANT` au niveau des colonnes.
- **Écriture** : le navigateur n'écrit jamais. Le serveur Express lit l'anomalie avec la clé `service_role` (lue dans `process.env` sans préfixe `VITE_`, donc jamais incluse dans le bundle client), et c'est le workflow n8n qui écrit le résultat de la vérification en base.
- **Résolution vérifiée** : « Marquer comme résolu » appelle le webhook n8n *Verify Anomaly Resolution*, protégé par un secret partagé (`X-Verify-Secret`, connu seulement du serveur et de n8n). n8n lit l'anomalie dans Supabase, relit sa ligne dans le Google Sheets et vérifie uniquement la règle concernée (voir [Détection et vérification](#détection-et-vérification)). L'anomalie n'est marquée résolue que si elle est corrigée ; sinon, ou si la vérification n'aboutit pas, seul `verification_status` change (`not_corrected` ou `verification_failed`).
- **Résolution réservée aux comptes connectés** : l'utilisateur se connecte par email et mot de passe (Supabase Auth). `POST /api/resolve-anomaly` exige son jeton de session (`Authorization: Bearer …`), que le serveur vérifie auprès de Supabase Auth avant de lancer la vérification. Le serveur transmet à n8n l'acronyme de l'utilisateur (`resolved_by`), tiré de son Display name, et journalise chaque résolution avec son email. Une IP est bloquée 15 minutes après 5 jetons invalides.
- **Lecture toujours anonyme** : même connecté, le dashboard lit avec un client distinct, sans session. La session ne sert qu'à autoriser les écritures.
- **Réseau** : le serveur n'écoute que sur `127.0.0.1`. Seul Caddy, sur la même machine, peut le joindre.

## Détection et vérification

| Règle | Type (`anomaly_type`) | Détection | Vérification |
| --- | --- | --- | --- |
| 1. Champ obligatoire vide (fournisseur, statut, devise, quantité, prix, incoterms, pays d'achat, responsable) | `champ_manquant` | code | code |
| 2. Livraison non saisie, plus de 30 jours après la date estimée | `champ_manquant` | code | code |
| 3. Statut (A à E) incohérent avec la date client la plus avancée | `statut_incoherent` | code | code |
| 4. Dates dans le mauvais ordre | `date_incoherente` | code | code |
| 5. Dates client complètes mais aucun suivi fournisseur | `date_incoherente` | code | code |
| 6. Commentaire (colonne `Comment`) qui contredit les dates ou le statut | `commentaire_incoherent` | LLM | code, puis LLM |

**Détection** : le nœud *Detect Rules* applique les règles 1 à 5 à chaque ligne. Seules les lignes qui ont un commentaire passent ensuite par le LLM (nœud *Basic LLM Chain*, règle 6), suivi d'une pause de 15 s entre deux appels. Le nœud *Code in JavaScript* réunit les deux résultats ; si la réponse du LLM est inutilisable, la ligne n'est pas synchronisée et repasse la nuit suivante.

**Ordre des dates (règle 4)** : côté client, `Order Received C.` → `Order Process C.` → livraison → `Invoice` → `Payment C.` ; côté fournisseur, `Order` → livraison → `Payment`. La livraison est la date réelle, ou à défaut la date estimée. Deux dates identiques sont acceptées.

**Vérification** :

- Elle porte sur une seule anomalie : la règle concernée est appliquée à la ligne actuelle. Les règles 1 à 5 sont entièrement écrites en code (nœud *Check Anomaly*). La règle 6 demande de comprendre un texte : le code contrôle d'abord la ligne, puis le LLM juge le commentaire (nœud *Analyze Comment*).
- Effacer une donnée ne suffit pas : pour les règles 3, 4 et 6, les données utilisées par la règle et saisies à la détection doivent le rester (commentaire compris) ; pour la règle 5, les dates client doivent rester saisies. Pour la règle 2, il faut saisir la livraison ou reporter la date estimée.
- Elle n'aboutit pas (`verification_failed`) si l'anomalie ou la ligne est introuvable, si le job, le client ou l'article de la ligne ont changé, si aucune règle ne couvre l'anomalie ou si le LLM échoue.

Les règles existent à deux endroits dans n8n : *Detect Rules* et le prompt du LLM dans le détecteur, *Check Anomaly* et *Analyze Comment* dans la vérification. Toute modification doit être reportée dans les deux, et les deux workflows publiés ensemble. Un nouveau type d'anomalie demande aussi d'élargir la contrainte `CHECK` sur `anomaly_type` et de compléter `ANOMALY_TYPES` dans [`src/lib/anomalies.js`](src/lib/anomalies.js).

**Google Sheets** : la colonne `Actual` de la feuille `Sync` assemble chaque ligne au format `Colonne: valeur|…`. La colonne `Comment` n'y figure que lorsqu'elle est remplie. Une ligne n'est analysée que si `Actual` diffère de `Last sync`.

## Fonctionnalités

- **Indicateurs clés** : total, non résolues, taux de résolution sous 48h, répartition par type.
- **Trois vues** : toutes les anomalies, **par job** et **par responsable**. Chaque job et chaque responsable a sa propre page, et les URL (`#jobs/7617`, `#responsibles/KWE`) sont partageables.
- **Filtres** par statut, type et responsable ; tri par date de détection.
- **Résolution vérifiée** : la correction est contrôlée dans le Google Sheets avant d'être confirmée (quelques secondes). En cas de refus, le message s'affiche et le statut indique « Vérif. : non corrigée » ou « Vérif. : échouée ».
- Affichage responsive : sur mobile, les tables deviennent des listes de cartes.

## Stack

React 19 · Vite · Express 5 · Supabase (`@supabase/supabase-js`) · Vitest · CSS sans framework.

## Démarrage en local

### 1. Base de données

La table `anomalies` doit être en lecture seule pour `anon` et `authenticated` (GRANT SELECT limité aux colonnes de [`src/lib/anomalyColumns.js`](src/lib/anomalyColumns.js), RLS activée avec une policy SELECT, aucun droit d'écriture). Les écritures passent uniquement par n8n (clé service role).

Colonnes alimentées par la vérification : `resolved_by` (text, acronyme à 3 lettres de la personne qui a résolu) et `verification_status` (text : `none`, `checking`, `confirmed`, `not_corrected`, `verification_failed`, garanti par une contrainte `CHECK`). Elles doivent être lisibles par le frontend :

```sql
grant select (resolved_by, verification_status) on public.anomalies to anon, authenticated;
```

**Ligne du Google Sheets** : la colonne générée `sheet_row` (`_row_number + 3`, lisible par `anon`) donne la ligne de la commande dans la feuille principale, dont les données commencent en ligne 5. Le dashboard l'affiche sans jamais lire `_row_number`.

**Types d'anomalie** : la contrainte `anomalies_anomaly_type_check` n'accepte que les quatre valeurs du tableau [Détection et vérification](#détection-et-vérification).

**Pas de doublons** : n8n ré-analyse toute une ligne du Google Sheets dès qu'elle change. Le trigger `trg_anomalies_skip_duplicate` ignore silencieusement l'insertion d'une anomalie non résolue déjà connue (même `job_id`, `_row_number`, `anomaly_type` et `field_name`, sans tenir compte de la casse), et l'index unique partiel `anomalies_unresolved_unique` sert de filet de sécurité. Une anomalie résolue qui réapparaît est bien réinsérée.

### 2. Comptes utilisateurs

Dans le dashboard Supabase :

1. *Authentication → Sign In / Providers* : laisser **Email** activé et **désactiver « Allow new users to sign up »**. Sinon, n'importe qui peut créer un compte et résoudre des anomalies.
2. *Authentication → Users → Add user → Create new user* : créer chaque compte habilité, en cochant **Auto Confirm User**.
3. Renseigner le **Display name** de chaque compte (prénom et nom) : le serveur en tire l'acronyme écrit dans `resolved_by` (« Lucien Andrieux » → `LAN`, « Jean-Claude Roux » → `JCR`, voir [`server/userAcronym.js`](server/userAcronym.js)). Sans Display name, l'acronyme vient de la partie locale de l'email.

### 3. Variables d'environnement

```bash
cp .env.example .env
```

| Variable | Utilisée par | Publique |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | frontend (build) et serveur | oui |
| `VITE_SUPABASE_ANON_KEY` | frontend (build) | oui (lecture seule) |
| `VITE_GOOGLE_SHEET_URL` | frontend (build), bouton « Google Sheets » masqué si vide | oui |
| `SUPABASE_SERVICE_ROLE_KEY` | serveur | **non** |
| `N8N_VERIFY_WEBHOOK_URL` | serveur : URL de production du webhook n8n (workflow actif) | — |
| `N8N_VERIFY_SECRET` | serveur : valeur de l'en-tête `X-Verify-Secret` | **non** |
| `PORT` | serveur (défaut `3000`) | — |

Les variables `VITE_*` sont intégrées au moment du build : il faut relancer `npm run build` après les avoir modifiées.

### 4. Lancer

```bash
npm install

# Développement du frontend (rechargement à chaud) → http://localhost:5173
npm run dev

# Version serveur, identique à la production → http://localhost:3000
npm run build && npm start
```

En développement, Vite relaie `/api` vers le serveur Express. Pour tester « Marquer comme résolu » avec `npm run dev`, lance aussi `npm start` dans un second terminal.

## Scripts

| Commande | Rôle |
| --- | --- |
| `npm run dev` | Frontend Vite en développement (port 5173) |
| `npm run build` | Build de production dans `dist/` |
| `npm start` | Serveur Express : sert `dist/` et l'API (port 3000) |
| `npm test` | Tests (Vitest) : logique métier, routage, serveur |
| `npm run lint` | ESLint |

## Déploiement (VPS Windows Server)

1. Sur le serveur, dans le dossier du projet : `npm ci`, créer `.env`, puis `npm run build`.
2. Installer le service avec [NSSM](https://nssm.cc/). Le serveur charge `.env` par rapport à son propre fichier : le dossier de démarrage n'a pas d'importance.
   ```powershell
   nssm install anomaly-dashboard "C:\Program Files\nodejs\node.exe" "C:\apps\anomaly-dashboard\server\index.js"
   nssm set anomaly-dashboard AppStdout C:\showcase\logs\dashboard.log
   nssm set anomaly-dashboard AppStderr C:\showcase\logs\dashboard.log
   nssm start anomaly-dashboard
   ```
3. Configurer Caddy (`Caddyfile`). Caddy obtient et renouvelle le certificat HTTPS tout seul :
   ```
   dashboard.example.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```
4. Pour une mise à jour, lancer [`scripts/deploy.bat`](scripts/deploy.bat) : `git pull`, `npm ci`, `npm run build`, puis `nssm restart anomaly-dashboard`, avec arrêt à la première erreur (le service n'est pas redémarré si le build échoue).
   - sur le VPS : double-clic sur `C:\apps\anomaly-dashboard\scripts\deploy.bat` (demande les droits administrateur) ;
   - à distance, par SSH avec un compte administrateur : `ssh <admin>@<vps> "C:\apps\anomaly-dashboard\scripts\deploy.bat --auto"` (ni fenêtre ni pause, code de sortie 1 en cas d'erreur).

## Structure

```
server/
├── index.js                   Point d'entrée : .env, client Supabase, écoute sur 127.0.0.1
├── app.js                     Application Express : API + build statique + fallback SPA
├── resolveAnomaly.js          POST /api/resolve-anomaly
├── verifyResolution.js        Client du webhook n8n de vérification
├── auth.js                    Lecture du jeton Bearer, limitation des échecs
├── userAcronym.js             Acronyme à 3 lettres de l'utilisateur (resolved_by)
└── tests/                     Tests du serveur (faux client Supabase)
scripts/
└── deploy.bat                 Déploiement sur le VPS (pull, install, build, redémarrage)
src/
├── lib/
│   ├── supabaseClient.js      Clients Supabase : lecture (anon) et authentification
│   ├── anomalies.js           Logique métier pure : KPIs, filtres, regroupements, formatage
│   ├── anomalyColumns.js      Colonnes exposées (partagé avec le serveur)
│   └── routes.js              Routage par hash (#jobs/…, #responsibles/…)
├── hooks/
│   ├── useAnomalies.js        Chargement, états, résolution vérifiée
│   ├── useAuth.js             Session Supabase Auth (email + mot de passe)
│   └── useHashRoute.js        Route courante et navigation
├── App.jsx                    Orchestration : données, session, filtres, choix de la page
├── pages/
│   ├── OverviewPage.jsx       Accueil : KPIs + anomalies à plat, par job ou par responsable
│   ├── JobPage.jsx            Détail d'un job
│   └── ResponsiblePage.jsx    Détail d'un responsable
└── components/
    ├── TopBar.jsx             Barre du haut (Google Sheets, actualisation, connexion)
    ├── GroupTable.jsx         Liste de groupes (jobs, responsables)
    ├── GroupDetail.jsx        Page de détail générique d'un groupe
    ├── AnomalyTable.jsx / AnomalyRow.jsx
    ├── KpiBar.jsx, Stat.jsx, ResolutionMeter.jsx
    ├── FilterBar.jsx, ViewSwitcher.jsx
    ├── Badges.jsx, ResolveAction.jsx
    └── AuthControls.jsx, LoginForm.jsx
```

## Limites connues

- Tous les comptes connectés ont les mêmes droits (pas de rôles) : l'accès se contrôle en créant ou supprimant des comptes dans Supabase.
- La résolution dépend de n8n : si le workflow est inactif ou injoignable, aucune anomalie ne peut être résolue. Les anomalies de commentaire dépendent aussi de Groq.
- Pour la règle 6, la détection repose sur le LLM, qui peut oublier une anomalie ou en signaler une à tort.
- Pour un commentaire, le LLM juge le texte actuel : le remplacer par une note sans rapport peut suffire à faire accepter la correction.
- La limitation des tentatives est en mémoire : elle repart de zéro au redémarrage du service.
- L'heure de `resolved_at` est celle du serveur n8n, pas `now()` côté Postgres.
