# SerjScrapper - Email Finder

Outil en ligne de commande pour trouver automatiquement des emails professionnels à partir d'un fichier CSV contenant des contacts (nom, prénom, entreprise).

---

## Qu'est-ce que ça fait ?

Tu as un fichier CSV avec des contacts professionnels (ex: export LinkedIn) mais il te manque leurs emails. Ce script :

1. **Lit ton fichier CSV** avec les colonnes `firstName`, `lastName`, `company_name`, `company_website`
2. **Pour chaque contact sans email** :
   - Visite le site web de l'entreprise et cherche des emails
   - Si rien trouvé, fait des recherches Google
   - Sélectionne l'email le plus pertinent (celui qui contient le nom/prénom)
3. **Génère un nouveau CSV** avec les emails trouvés

---

## Prérequis

Tu dois avoir installé sur ton Mac :

### 1. Homebrew (gestionnaire de paquets macOS)

Ouvre Terminal et colle :

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

Suis les instructions à l'écran.

### 2. Node.js (version 18 ou plus)

```bash
brew install node
```

Vérifie l'installation :

```bash
node --version
```

Tu dois voir `v18.x.x` ou `v20.x.x`. Si tu vois `v16.x.x`, fais :

```bash
brew upgrade node
```

---

## Installation du projet

### 1. Télécharge le projet

```bash
cd ~/Desktop  # ou le dossier de ton choix
git clone <url-du-repo> serjscrapper
cd serjscrapper
```

Ou si tu as déjà le dossier, va dedans :

```bash
cd /chemin/vers/serjscrapper
```

### 2. Installe les dépendances Node.js

```bash
npm install
```

### 3. Installe le navigateur Chromium

```bash
npx playwright install chromium
```

Cette commande télécharge ~150 Mo (le navigateur utilisé pour visiter les sites).

---

## Préparation du fichier CSV

Ton CSV doit avoir au minimum ces colonnes :

| Colonne | Description | Exemple |
|---------|-------------|---------|
| `firstName` | Prénom | Jean |
| `lastName` | Nom | Dupont |
| `company_name` | Nom de l'entreprise | Acme Corp |
| `company_website` | Site web (optionnel mais recommandé) | https://acme.com |
| `proEmail` | Colonne à remplir (vide ou existante) | |

**Exemple de CSV :**

```csv
firstName,lastName,company_name,company_website,proEmail
Jean,Dupont,Acme Corp,https://acme.com,
Marie,Martin,Tech SA,https://tech-sa.fr,marie@tech-sa.fr
Pierre,Durand,Startup Inc,,
```

- Jean : pas d'email → sera recherché
- Marie : email déjà présent → sera ignorée
- Pierre : pas de site web → recherche Google uniquement

---

## Lancer le script

### Commande de base

```bash
node scraper.js proEmail
```

- `proEmail` = nom de la colonne CSV à remplir avec les emails trouvés
- Le script cherche automatiquement le premier fichier `.csv` du dossier

### Avec un fichier spécifique

```bash
node scraper.js proEmail ./mon_fichier.csv
```

### ⚠️ CAPTCHA au premier lancement

Au début, Google va probablement afficher un CAPTCHA. **C'est normal.**

1. Un navigateur Chrome s'ouvre
2. Le terminal affiche : `[!] CAPTCHA - Résolvez-le manuellement...`
3. **Clique sur le CAPTCHA dans Chrome** pour le résoudre
4. Le script reprend automatiquement

💡 **Un seul CAPTCHA suffit** généralement pour toute la session.

---

## Ce qui se passe quand tu lances le script

1. **Un navigateur Chrome s'ouvre** (mode visible, pas caché)
2. **Pour chaque contact** :
   - Le script affiche le nom et l'entreprise
   - Il visite le site web de l'entreprise (si disponible)
   - Il parcourt les pages /contact, /about, /team, etc.
   - Si rien trouvé, il fait des recherches Google
   - Il affiche le résultat (TROUVÉ ou NON TROUVÉ)
3. **À la fin** : un nouveau fichier `*_enriched.csv` est créé

### Exemple de sortie dans le terminal

```
Fichier: contacts.csv
38 contacts
26 à traiter, 12 déjà avec email

Démarrage navigateur (mode visible)...
→ CAPTCHA: résolvez manuellement si besoin

============================================================
[1/38]
  [Jean Dupont] - Acme Corp (acme.com)
    [Crawl] acme.com
      [1/10] https://acme.com
         → 2 email(s)
      [2/10] https://acme.com/contact
         → 1 email(s)
      ✓ Bon match trouvé, arrêt du crawl
    ✓ TROUVÉ (site): jean.dupont@acme.com

[2/38]
  [Marie Martin] - Tech SA (tech-sa.fr)
    → Déjà présent: marie@tech-sa.fr

[3/38]
  [Pierre Durand] - Startup Inc
    [Fallback Google]
    [Google] "email Pierre Durand"
      5 résultats
      -> https://example.com/profile/pierre...
         1 email(s)
    ✓ TROUVÉ (Google): pierre.durand@gmail.com

============================================================
RÉSUMÉ
============================================================
✓ Trouvés:    15
→ Existants:  12
✗ Non trouvés: 11

Fichier: contacts_enriched.csv
```

---

## Gestion des CAPTCHAs Google

Si Google affiche un CAPTCHA (vérification "Je ne suis pas un robot") :

1. **Le script pause automatiquement** et affiche :
   ```
   [!] CAPTCHA - Résolvez-le manuellement...
   ```

2. **Clique sur le CAPTCHA** dans le navigateur Chrome qui s'est ouvert

3. **Le script reprend automatiquement** une fois résolu :
   ```
   [✓] CAPTCHA résolu
   ```

💡 En général, un seul CAPTCHA au début suffit pour toute la session.

---

## Comment le script choisit les bons emails ?

### Scoring

Chaque email trouvé reçoit un score :

| Critère | Points |
|---------|--------|
| Contient le prénom (ex: "jean" dans "jean.dupont@...") | +30 |
| Contient le nom (ex: "dupont" dans "jean.dupont@...") | +30 |
| Domaine de l'entreprise (ex: "@acme.com") | +25 |
| Format prenom.nom@ | +15 |

**Score > 50 = Bon match** → Le script s'arrête et prend cet email.

### Validation du domaine

Pour éviter les faux positifs, un email n'est accepté que si :

- Il utilise le domaine de l'entreprise (`@acme.com`)
- OU c'est un email personnel connu (gmail, outlook, orange.fr, etc.)

**Exemple de rejet :**
- Contact : "Jean Dupont" chez "Acme Corp" (acme.com)
- Email trouvé : `jean.dupont@autreentreprise.fr`
- → Rejeté car le domaine ne correspond pas

---

## Configuration avancée

Dans `scraper.js`, tu peux modifier la section `CONFIG` :

```javascript
const CONFIG = {
  minDelay: 3000,        // 3s minimum entre chaque page
  maxDelay: 6000,        // 6s maximum (aléatoire)
  pageTimeout: 15000,    // 15s max d'attente par page
  maxCrawlDepth: 2,      // Profondeur du crawl sur un site
  maxPagesPerSite: 10    // Max de pages visitées par site
};
```

---

## Dépannage

### "Playwright requires Node.js 18 or higher"

```bash
brew upgrade node
node --version  # doit afficher v18+ ou v20+
```

### "Executable doesn't exist" (Chromium)

```bash
npx playwright install chromium
```

### Le script ne trouve pas mon CSV

Vérifie que tu es dans le bon dossier :

```bash
cd /chemin/vers/serjscrapper
ls *.csv  # doit afficher ton fichier
```

### Beaucoup de "NON TROUVÉ"

- Vérifie que la colonne `company_website` est remplie dans ton CSV
- Les contacts sans site web n'utilisent que Google (moins efficace)

---

## Fichiers du projet

```
serjscrapper/
├── README.md                 # Cette documentation
├── package.json              # Dépendances Node.js
├── scraper.js                # Le script principal
├── ton_fichier.csv           # Ton fichier d'entrée
└── ton_fichier_enriched.csv  # Fichier généré (après exécution)
```

---

## Résumé des commandes

```bash
# Installation (une seule fois)
brew install node
npm install
npx playwright install chromium

# Lancer le script
node scraper.js proEmail

# Ou avec un fichier spécifique
node scraper.js proEmail ./contacts.csv
```
