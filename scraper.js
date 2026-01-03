#!/usr/bin/env node
/**
 * SerjScrapper - Email Finder
 *
 * Trouve des emails professionnels à partir d'un CSV de contacts.
 *
 * STRATÉGIE:
 * 1. Scraper le site web de l'entreprise (récursif, suit les liens)
 * 2. Fallback: 2-3 recherches Google
 * 3. Abandon si pas de bon match
 *
 * Usage: node scraper.js <colonne> [fichier.csv]
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const { stringify } = require('csv-stringify/sync');
const { chromium } = require('playwright');

// =============================================================================
// CONFIGURATION
// =============================================================================

const CONFIG = {
  minDelay: 3000,        // 3s minimum entre requêtes
  maxDelay: 6000,        // 6s maximum
  pageTimeout: 15000,    // 15s timeout par page
  maxCrawlDepth: 2,      // Profondeur max du crawl (0=page d'accueil, 1=liens directs, 2=liens de liens)
  maxPagesPerSite: 10,   // Max pages à visiter par site
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
};

// Pages prioritaires à chercher sur un site
const PRIORITY_PATHS = [
  '/contact', '/contacts', '/contact-us', '/contactez-nous', '/nous-contacter',
  '/about', '/about-us', '/a-propos', '/qui-sommes-nous',
  '/team', '/equipe', '/notre-equipe', '/team-members',
  '/mentions-legales', '/legal', '/impressum'
];

// Sites à ignorer dans les résultats Google
const BLOCKED_SITES = [
  'google.', 'youtube.', 'linkedin.', 'facebook.', 'twitter.', 'instagram.',
  'rocketreach.', 'signalhire.', 'lusha.', 'zoominfo.', 'hunter.io', 'apollo.io',
  'pappers.fr', 'societe.com', 'societeinfo.com', 'verif.com', 'manageo.fr',
  'entreprises.lefigaro.fr', 'rubypayeur.com', 'infogreffe.fr', 'creditsafe.'
];

// Providers email perso connus
const KNOWN_EMAIL_PROVIDERS = [
  'gmail.com', 'googlemail.com', 'outlook.com', 'outlook.fr', 'hotmail.com', 'hotmail.fr',
  'yahoo.com', 'yahoo.fr', 'protonmail.com', 'proton.me', 'icloud.com', 'me.com',
  'orange.fr', 'wanadoo.fr', 'free.fr', 'sfr.fr', 'laposte.net', 'bbox.fr',
  'live.com', 'live.fr', 'msn.com', 'aol.com', 'mail.com', 'gmx.com', 'gmx.fr'
];

// Extensions fichiers à rejeter (faux positifs)
const FAKE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.pdf', '.js', '.css'];

// Emails techniques à ignorer
const IGNORED_PATTERNS = ['noreply@', 'no-reply@', 'mailer-daemon@', 'postmaster@', 'example@', 'test@'];

// =============================================================================
// UTILITAIRES
// =============================================================================

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const randomDelay = () => Math.floor(Math.random() * (CONFIG.maxDelay - CONFIG.minDelay)) + CONFIG.minDelay;

/**
 * Nettoie un nom (enlève emojis, titres, caractères spéciaux)
 */
function cleanName(name) {
  if (!name) return '';
  return name
    .replace(/[^\p{L}\s-]/gu, '')
    .replace(/\s+(MBA|PhD|Dr|Mr|Mrs|Ms)\.?\s*/gi, ' ')
    .trim();
}

/**
 * Extrait le domaine d'une URL
 */
function getDomain(url) {
  try {
    if (!url) return null;
    if (!url.startsWith('http')) url = 'https://' + url;
    const parsed = new URL(url);
    return parsed.hostname.replace('www.', '');
  } catch {
    return null;
  }
}

/**
 * Normalise une URL
 */
function normalizeUrl(url) {
  if (!url) return null;
  url = url.trim();
  if (!url.startsWith('http')) url = 'https://' + url;
  return url.replace(/\/+$/, '');
}

// =============================================================================
// EXTRACTION & VALIDATION D'EMAILS
// =============================================================================

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi;

/**
 * Extrait les emails d'un texte
 */
function extractEmails(text) {
  if (!text) return [];
  const matches = text.match(EMAIL_REGEX) || [];
  return [...new Set(matches)]
    .map(e => e.toLowerCase())
    .filter(email => {
      // Rejeter extensions fichiers
      if (FAKE_EXTENSIONS.some(ext => email.endsWith(ext))) return false;
      // Rejeter patterns @2x (images retina)
      if (/@\d+x\./.test(email)) return false;
      // Rejeter TLD trop long
      if (email.split('.').pop().length > 6) return false;
      // Rejeter patterns techniques
      if (IGNORED_PATTERNS.some(p => email.includes(p))) return false;
      return true;
    });
}

/**
 * Vérifie si le domaine email est acceptable
 */
function isEmailDomainOk(email, companyDomain) {
  const emailDomain = email.split('@')[1];
  if (!emailDomain) return false;

  // Provider perso → OK
  if (KNOWN_EMAIL_PROVIDERS.includes(emailDomain)) return true;

  // Domaine entreprise → OK
  if (companyDomain && emailDomain.includes(companyDomain)) return true;

  // Pas de domaine connu → accepter tout
  if (!companyDomain) return true;

  return false;
}

/**
 * Score un email par rapport à un contact
 *
 * +30: contient prénom
 * +30: contient nom
 * +25: domaine entreprise
 * +15: format prenom.nom
 */
function scoreEmail(email, firstName, lastName, companyDomain) {
  let score = 0;
  const emailLower = email.toLowerCase();
  const first = cleanName(firstName).toLowerCase().replace(/\s+/g, '');
  const last = cleanName(lastName).toLowerCase().replace(/\s+/g, '');

  if (first && emailLower.includes(first)) score += 30;
  if (last && emailLower.includes(last)) score += 30;
  if (companyDomain && emailLower.includes(companyDomain)) score += 25;
  if (emailLower.includes(first + '.' + last)) score += 15;

  return score;
}

/**
 * Sélectionne le meilleur email parmi une liste
 */
function selectBestEmail(emails, firstName, lastName, companyDomain) {
  if (!emails || emails.length === 0) return null;

  // Filtrer par domaine acceptable
  const valid = emails.filter(e => isEmailDomainOk(e, companyDomain));
  if (valid.length === 0) return null;

  // Scorer et trier
  const scored = valid.map(email => ({
    email,
    score: scoreEmail(email, firstName, lastName, companyDomain)
  })).sort((a, b) => b.score - a.score);

  // Retourner seulement si score > 0
  return scored[0].score > 0 ? scored[0].email : null;
}

// =============================================================================
// CRAWL RÉCURSIF DE SITE WEB
// =============================================================================

/**
 * Extrait les liens internes d'une page
 */
async function extractInternalLinks(page, baseUrl) {
  const baseDomain = getDomain(baseUrl);

  try {
    const links = await page.evaluate((baseDomain) => {
      const anchors = document.querySelectorAll('a[href]');
      const urls = [];
      for (const a of anchors) {
        const href = a.getAttribute('href');
        if (!href) continue;

        // Construire URL absolue
        let fullUrl;
        try {
          fullUrl = new URL(href, window.location.origin).href;
        } catch { continue; }

        // Garder seulement les liens internes
        if (fullUrl.includes(baseDomain) && !fullUrl.includes('#')) {
          urls.push(fullUrl);
        }
      }
      return [...new Set(urls)];
    }, baseDomain);

    return links;
  } catch {
    return [];
  }
}

/**
 * Scrape une page pour les emails
 */
async function scrapePage(page, url) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: CONFIG.pageTimeout });
    await sleep(1500);

    const content = await page.content();

    // Emails dans les liens mailto:
    const mailtoEmails = await page.evaluate(() => {
      const links = document.querySelectorAll('a[href^="mailto:"]');
      return Array.from(links).map(l => l.getAttribute('href').replace('mailto:', '').split('?')[0]);
    });

    // Emails dans le texte
    const textEmails = extractEmails(content);

    return [...new Set([...mailtoEmails, ...textEmails])];
  } catch {
    return [];
  }
}

/**
 * Crawl récursif d'un site web
 */
async function crawlWebsite(page, baseUrl, firstName, lastName) {
  const domain = getDomain(baseUrl);
  const visited = new Set();
  const allEmails = [];
  const toVisit = [{ url: normalizeUrl(baseUrl), depth: 0 }];

  console.log(`    [Crawl] ${domain}`);

  // Ajouter les pages prioritaires
  for (const path of PRIORITY_PATHS) {
    toVisit.push({ url: normalizeUrl(baseUrl) + path, depth: 1 });
  }

  while (toVisit.length > 0 && visited.size < CONFIG.maxPagesPerSite) {
    const { url, depth } = toVisit.shift();

    // Skip si déjà visité ou trop profond
    if (visited.has(url) || depth > CONFIG.maxCrawlDepth) continue;
    visited.add(url);

    const shortUrl = url.length > 50 ? url.substring(0, 47) + '...' : url;
    console.log(`      [${visited.size}/${CONFIG.maxPagesPerSite}] ${shortUrl}`);

    // Scraper la page
    const emails = await scrapePage(page, url);
    allEmails.push(...emails);

    if (emails.length > 0) {
      console.log(`         → ${emails.length} email(s)`);
    }

    // Vérifier si on a un bon match
    const best = selectBestEmail([...new Set(allEmails)], firstName, lastName, domain);
    if (best && scoreEmail(best, firstName, lastName, domain) > 50) {
      console.log(`      ✓ Bon match trouvé, arrêt du crawl`);
      return best;
    }

    // Extraire les liens pour continuer
    if (depth < CONFIG.maxCrawlDepth) {
      const links = await extractInternalLinks(page, baseUrl);
      for (const link of links) {
        if (!visited.has(link)) {
          toVisit.push({ url: link, depth: depth + 1 });
        }
      }
    }

    await sleep(randomDelay());
  }

  // Retourner le meilleur trouvé
  const uniqueEmails = [...new Set(allEmails)];
  const best = selectBestEmail(uniqueEmails, firstName, lastName, domain);

  if (best) {
    const score = scoreEmail(best, firstName, lastName, domain);
    console.log(`      Meilleur: ${best} (score=${score})`);
  } else if (uniqueEmails.length > 0) {
    console.log(`      ${uniqueEmails.length} email(s) trouvés mais aucun match`);
  } else {
    console.log(`      Aucun email trouvé`);
  }

  return best;
}

// =============================================================================
// RECHERCHE GOOGLE (FALLBACK)
// =============================================================================

/**
 * Vérifie présence CAPTCHA
 */
async function hasCaptcha(page) {
  const content = await page.content();
  return content.includes('unusual traffic') || content.includes('captcha') || content.includes('recaptcha');
}

/**
 * Attend résolution manuelle du CAPTCHA
 */
async function waitForCaptcha(page) {
  console.log(`      [!] CAPTCHA - Résolvez-le manuellement...`);

  for (let i = 0; i < 24; i++) {
    await sleep(5000);
    if (!await hasCaptcha(page)) {
      console.log(`      [✓] CAPTCHA résolu`);
      await sleep(3000);
      return true;
    }
  }
  console.log(`      [!] Timeout CAPTCHA`);
  return false;
}

/**
 * Recherche Google et récupère les URLs
 */
async function googleSearch(page, query) {
  const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;

  try {
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.pageTimeout });
    await sleep(2000);

    if (await hasCaptcha(page)) {
      if (!await waitForCaptcha(page)) return [];
      // Relancer la recherche
      await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.pageTimeout });
      await sleep(2000);
    }

    // Extraire les URLs des résultats
    const urls = await page.evaluate((blocked) => {
      const results = [];
      const links = document.querySelectorAll('a[href]');
      for (const link of links) {
        const href = link.getAttribute('href');
        if (href && href.startsWith('http') && !blocked.some(b => href.includes(b))) {
          results.push(href);
        }
      }
      return [...new Set(results)].slice(0, 8);
    }, BLOCKED_SITES);

    return urls;
  } catch (err) {
    console.log(`      [!] Erreur: ${err.message}`);
    return [];
  }
}

/**
 * Recherche Google avec fallback (2-3 tentatives)
 */
async function googleFallback(page, firstName, lastName, companyName, companyDomain) {
  const first = cleanName(firstName).split(' ')[0];
  const last = cleanName(lastName);

  // Seulement 2 recherches en fallback
  const queries = [
    `email ${first} ${last}`,
    companyName ? `contact email ${companyName}` : null
  ].filter(Boolean);

  for (const query of queries) {
    console.log(`    [Google] "${query}"`);

    const urls = await googleSearch(page, query);
    if (urls.length === 0) continue;

    console.log(`      ${urls.length} résultats`);

    const allEmails = [];
    for (const url of urls.slice(0, 5)) {
      const shortUrl = url.length > 50 ? url.substring(0, 47) + '...' : url;
      console.log(`      -> ${shortUrl}`);

      const emails = await scrapePage(page, url);
      allEmails.push(...emails);

      if (emails.length > 0) {
        console.log(`         ${emails.length} email(s)`);
      }

      // Vérifier bon match
      const best = selectBestEmail([...new Set(allEmails)], firstName, lastName, companyDomain);
      if (best && scoreEmail(best, firstName, lastName, companyDomain) > 50) {
        return best;
      }

      await sleep(randomDelay());
    }

    // Meilleur de cette recherche
    const best = selectBestEmail([...new Set(allEmails)], firstName, lastName, companyDomain);
    if (best) return best;

    await sleep(randomDelay());
  }

  return null;
}

// =============================================================================
// ORCHESTRATION
// =============================================================================

/**
 * Trouve l'email d'un contact
 */
async function findEmail(page, contact, targetColumn) {
  const firstName = contact.firstName || '';
  const lastName = contact.lastName || '';
  const companyName = contact.company_name || '';
  const companyWebsite = contact.company_website || '';
  const companyDomain = getDomain(companyWebsite);

  console.log(`\n  [${firstName} ${lastName}]${companyName ? ` - ${companyName}` : ''}${companyDomain ? ` (${companyDomain})` : ''}`);

  // Skip si email déjà présent
  if (contact[targetColumn] && contact[targetColumn].trim()) {
    console.log(`    → Déjà présent: ${contact[targetColumn]}`);
    return contact[targetColumn];
  }

  let email = null;

  // STRATÉGIE 1: Crawl du site entreprise
  if (companyWebsite) {
    email = await crawlWebsite(page, companyWebsite, firstName, lastName);
    if (email) {
      console.log(`    ✓ TROUVÉ (site): ${email}`);
      return email;
    }
  }

  // STRATÉGIE 2: Fallback Google (2 recherches max)
  console.log(`    [Fallback Google]`);
  email = await googleFallback(page, firstName, lastName, companyName, companyDomain);
  if (email) {
    console.log(`    ✓ TROUVÉ (Google): ${email}`);
    return email;
  }

  console.log(`    ✗ NON TROUVÉ`);
  return null;
}

// =============================================================================
// MAIN
// =============================================================================

async function main() {
  const args = process.argv.slice(2);

  if (args.length < 1) {
    console.log('Usage: node scraper.js <colonne> [fichier.csv]');
    console.log('Exemple: node scraper.js proEmail ./contacts.csv');
    process.exit(1);
  }

  const targetColumn = args[0];
  let csvPath = args[1];

  // Trouver le CSV si non spécifié
  if (!csvPath) {
    const files = fs.readdirSync('.').filter(f => f.endsWith('.csv'));
    if (files.length === 0) {
      console.error('Erreur: Aucun fichier CSV trouvé');
      process.exit(1);
    }
    csvPath = files[0];
  }

  if (!fs.existsSync(csvPath)) {
    console.error(`Erreur: Fichier non trouvé: ${csvPath}`);
    process.exit(1);
  }

  // Lire CSV
  console.log(`\nFichier: ${csvPath}`);
  const records = parse(fs.readFileSync(csvPath, 'utf-8'), {
    columns: true,
    skip_empty_lines: true,
    relax_quotes: true
  });

  console.log(`${records.length} contacts`);

  if (records.length > 0 && !(targetColumn in records[0])) {
    console.error(`Erreur: Colonne "${targetColumn}" non trouvée`);
    process.exit(1);
  }

  const toProcess = records.filter(r => !r[targetColumn] || !r[targetColumn].trim());
  console.log(`${toProcess.length} à traiter, ${records.length - toProcess.length} déjà avec email`);

  // Lancer navigateur
  console.log('\nDémarrage navigateur (mode visible)...');
  console.log('→ CAPTCHA: résolvez manuellement si besoin\n');

  const browser = await chromium.launch({
    headless: false,
    args: ['--disable-blink-features=AutomationControlled']
  });

  const context = await browser.newContext({
    userAgent: CONFIG.userAgent,
    viewport: { width: 1280, height: 800 }
  });

  const page = await context.newPage();

  // Stats
  let found = 0, notFound = 0, skipped = 0;

  console.log('='.repeat(60));

  for (let i = 0; i < records.length; i++) {
    console.log(`[${i + 1}/${records.length}]`);

    try {
      const email = await findEmail(page, records[i], targetColumn);

      if (email && email !== records[i][targetColumn]) {
        records[i][targetColumn] = email;
        found++;
      } else if (records[i][targetColumn]) {
        skipped++;
      } else {
        notFound++;
      }
    } catch (err) {
      console.error(`    [!] Erreur: ${err.message}`);
      notFound++;
    }

    if (i < records.length - 1) {
      await sleep(randomDelay());
    }
  }

  await browser.close();

  // Sauvegarder
  const outputPath = csvPath.replace('.csv', '_enriched.csv');
  fs.writeFileSync(outputPath, stringify(records, { header: true }));

  console.log('\n' + '='.repeat(60));
  console.log('RÉSUMÉ');
  console.log('='.repeat(60));
  console.log(`✓ Trouvés:  ${found}`);
  console.log(`→ Existants: ${skipped}`);
  console.log(`✗ Non trouvés: ${notFound}`);
  console.log(`\nFichier: ${outputPath}`);
}

main().catch(err => {
  console.error('Erreur fatale:', err);
  process.exit(1);
});
