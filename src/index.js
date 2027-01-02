const { Client, Events, GatewayIntentBits } = require('discord.js');
const { config, assertConfig } = require('./config');

assertConfig(['discord.token', 'channels.sessionAtm', 'mongo.uri']);

const { connectDatabase, disconnectDatabase } = require('./database/mongoose');
const { handleInteraction } = require('./interactions');
const { deployCommands } = require('./commands/deploy');
const { startJobs } = require('./jobs');
const { applySavedPresence } = require('./gestion/botPresence');
const { migrateVehicleTags } = require('./gestion/vehicleTags');
const { printStartupReport } = require('./startupReport');
const { logAction } = require('./utils/logger');

// GuildMembers (intent privilégié) : nécessaire pour lister les membres ayant le rôle superviseur (/gestion → Liste des superviseurs)
// et les employés (/patrouille).
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });

/** Met en cache les membres des serveurs (le cache reste ensuite à jour grâce à l'intent GuildMembers). */
async function cacheGuildMembers(readyClient) {
  for (const guild of readyClient.guilds.cache.values()) {
    try {
      await guild.members.fetch();
    } catch (error) {
      console.error(`[Discord] Impossible de charger les membres de « ${guild.name} » :`, error);
    }
  }
}

client.once(Events.ClientReady, async (readyClient) => {
  await deployCommands(readyClient);
  await cacheGuildMembers(readyClient);
  startJobs(readyClient);
  // Tableau de démarrage : bot, serveur, commandes, salons, rôles, base, réglages et remarques.
  await printStartupReport(readyClient).catch((error) => console.error('[Bot] Tableau de démarrage impossible :', error));
});

// Statut et activité du bot (/gestion → Statut du bot) : remis à chaque connexion (Discord les oublie après une reconnexion complète).
client.on(Events.ShardReady, () => {
  applySavedPresence(client).catch((error) => console.error('[Bot] Statut du bot non appliqué :', error));
});

client.on(Events.InteractionCreate, handleInteraction);

async function shutdown(signal) {
  logAction('Bot', `${signal} reçu, arrêt en cours…`);
  await client.destroy();
  await disconnectDatabase();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (error) => console.error('[Bot] Promesse rejetée non gérée :', error));

(async () => {
  try {
    await connectDatabase(config.mongo.uri, config.mongo.dbName);
    await migrateVehicleTags().catch((error) => console.error('[BDD] Conversion des tags des véhicules impossible :', error));
    await client.login(config.discord.token);
  } catch (error) {
    console.error('[Bot] Démarrage impossible :', error);
    process.exit(1);
  }
})();
