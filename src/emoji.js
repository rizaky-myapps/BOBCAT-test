const fs = require('node:fs');
const dotenv = require('dotenv');
const { ensureLocalFile } = require('./utils/localFile');
const { logAction } = require('./utils/logger');

const KEYS = [
  // Statuts des sessions
  'STATUT_PROGRAMMEE',
  'STATUT_EN_ATTENTE',
  'STATUT_EN_COURS',
  'STATUT_TERMINEE',
  'STATUT_ANNULEE',
  // Logos du dispatch
  'CO_ATM',
  'SUPERVISEUR',
  'CONDUCTEUR',
  'U2R',
  'FUSIL_A_POMPE',
  'NOUVEAU',
  // Boutons de l'aperçu (/atm)
  'BOUTON_DATE',
  'BOUTON_INFORMATIONS',
  'BOUTON_SUPERVISEUR',
  'BOUTON_PING_OUI',
  'BOUTON_PING_NON',
  'BOUTON_AGENTS_A_LA_MAIN',
  'BOUTON_POSTER',
  'BOUTON_NOUVELLE_SESSION',
  // Boutons de la supervision
  'BOUTON_SUPERVISION_OUI',
  'BOUTON_SUPERVISION_NON',
  // Boutons de la session
  'BOUTON_GESTION',
  'BOUTON_STOP',
  'BOUTON_NOUVELLE_PDS',
  'BOUTON_CONDUCTEUR',
  'BOUTON_REMPLACANTS',
  'BOUTON_OUI_ANNULER',
  'BOUTON_OUI_TERMINER',
  'BOUTON_OUI_COMMENCER',
  'BOUTON_RETOUR',
  // Boutons des PDS
  'BOUTON_MODIFIER_PDS',
  'BOUTON_SUPPRIMER_PDS',
  'BOUTON_ANNULER_SUPPRESSION',
  // Lieux de patrouille (« Quand s'y rendre ? »)
  'LIEU_DISPONIBLE',
  'LIEU_ENTREPRISE_OUVERTE',
  'LIEU_APPEL_CENTRALE',
  'BOUTON_MODIFIER_LIEU',
  // Messages
  'ERREUR',
  'INTERDIT',
  'VERROUILLE',
  'INFO',
  'SUCCES',
  'ATTENTION',
  'ATTENTE',
  'EXPIRE',
  'RAPPEL',
  'DATE',
  'ENVOI',
  'SUPPRESSION',
  'RETOUR',
  'AGENTS',
  'REMPLACEMENT',
  'DISPATCH_A_FAIRE',
  'SESSION_COMMENCEE',
  'SESSION_TERMINEE',
  'SESSION_ANNULEE',
];

/** Lit un fichier au format .env. */
function parseFile(file) {
  try {
    return dotenv.parse(fs.readFileSync(file));
  } catch (error) {
    throw new Error(`Fichier des émojis illisible (${file}) : ${error.message}`);
  }
}

/** Émoji du serveur : <:nom:id> (ou <a:nom:id> s'il est animé). */
const isCustomEmoji = (value) => /^<a?:\w{2,32}:\d{17,20}>$/.test(value);

/**
 * Valeur d'une clé : « 🛡️ » (émoji normal), « <:nom:id> » (émoji du serveur) ou les deux séparés par « | »,
 * dans n'importe quel ordre : « <:nom:id> | 🛡️ ».
 * @returns {{ custom: string|null, plain: string|null }|null}
 */
function parseValue(raw) {
  const parts = String(raw ?? '')
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  return { custom: parts.find(isCustomEmoji) ?? null, plain: parts.find((part) => !isCustomEmoji(part)) ?? null };
}

/**
 * Lit emoji.txt (format .env, à la racine du projet, non suivi par git). Chaque clé peut avoir un émoji du
 * serveur et un émoji normal : « CLE=<:nom:id> | 🛡️ ». L'émoji du serveur est utilisé partout où Discord
 * l'affiche ; l'émoji normal là où il ne s'affiche pas (texte des listes de choix). Sans émoji normal,
 * c'est celui de emoji.example.txt. Une clé absente ou vide prend la valeur de emoji.example.txt.
 * @returns {Readonly<Record<string, string>> & { plain: Readonly<Record<string, string>> }}
 *   EMOJI.CLE : émoji à afficher ; EMOJI.plain.CLE : émoji normal (jamais un émoji du serveur).
 */
function loadEmojis() {
  const { file, example } = ensureLocalFile('emoji.txt', 'emoji.example.txt');
  const values = parseFile(file);
  const defaults = parseFile(example);

  const fromDefaults = KEYS.filter((key) => !parseValue(values[key]));
  const missing = fromDefaults.filter((key) => !parseValue(defaults[key]));
  if (missing.length) throw new Error(`Émojis manquants dans emoji.txt : ${missing.join(', ')}`);
  if (fromDefaults.length) {
    logAction('Config', `emoji.txt : valeur par défaut (emoji.example.txt) utilisée pour ${fromDefaults.join(', ')}`);
  }

  const main = {};
  const plain = {};
  for (const key of KEYS) {
    const local = parseValue(values[key]);
    const fallback = parseValue(defaults[key]);
    main[key] = local?.custom ?? local?.plain ?? fallback.custom ?? fallback.plain;
    plain[key] = local?.plain ?? fallback.plain ?? main[key];
  }
  Object.defineProperty(main, 'plain', { value: Object.freeze(plain), enumerable: false });
  return Object.freeze(main);
}

module.exports = loadEmojis();
