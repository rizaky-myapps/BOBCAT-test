const { ActionRowBuilder, ContainerBuilder, MessageFlags, StringSelectMenuBuilder } = require('discord.js');
const { separator } = require('../utils/v2');
const { ephemeralPanel, panelMessage, text } = require('./ui');
const EMOJI = require('../emoji');

/** Parties de /gestion (chacune ouvre son panneau, visible uniquement par soi). */
const GESTION_OPTIONS = [
  {
    value: 'lieux',
    label: 'Lieu de patrouille',
    description: "Gérer les entreprises, le temps max par passage, le nombre d'heures max par semaine, etc.",
    emoji: EMOJI.MENU_GESTION_LIEUX,
  },
  {
    value: 'sup',
    label: 'Liste des superviseurs',
    description: 'Ajouter / Supprimer un ou plusieurs superviseurs ATM',
    emoji: EMOJI.MENU_GESTION_SUPERVISEURS,
  },
  {
    value: 'vehicules',
    label: 'Liste des véhicules',
    description: "Véhicules de l'entreprise avec le nombre de km du prochain entretien et disponibilité pour les ATM",
    emoji: EMOJI.MENU_GESTION_VEHICULES,
  },
  {
    value: 'tags',
    label: 'Tags des véhicules',
    description: 'Créer / Modifier / Supprimer des tags de véhicules et leurs missions',
    emoji: EMOJI.MENU_GESTION_TAGS,
  },
  {
    value: 'sep',
    label: 'Séparateur de semaine',
    description: 'Ajouter / Supprimer des séparateurs de semaine dans un ou plusieurs salons ou fils',
    emoji: EMOJI.MENU_GESTION_SEPARATEURS,
  },
  {
    value: 'bot',
    label: 'Statut du bot',
    description: 'Statut (en ligne, inactif, ne pas déranger, invisible), statut personnalisé et activité du bot',
    emoji: EMOJI.MENU_GESTION_BOT,
  },
];

/** Container du menu de gestion, sans la partie ouverte (`open`) dans la liste. */
function menuContainer(open = null) {
  const select = new StringSelectMenuBuilder()
    .setCustomId('ges:menu')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(GESTION_OPTIONS.filter((option) => option.value !== open));
  return new ContainerBuilder()
    .addTextDisplayComponents(text('# MENU DE GESTION\n- Que souhaitez-vous gérer ?'))
    .addActionRowComponents(new ActionRowBuilder().addComponents(select));
}

/** Réponse à /gestion (visible uniquement par soi). */
const renderGestionMenu = () => ephemeralPanel(panelMessage(menuContainer()));

/**
 * Message /gestion avec une partie ouverte : le menu (sans cette partie dans la liste), puis le container de la
 * partie en dessous, dans le même message.
 * @param {'lieux'|'sup'|'vehicules'|'tags'|'sep'|'bot'} open
 * @param {import('discord.js').ContainerBuilder} container
 */
const gestionMessage = (open, container) => ({
  flags: MessageFlags.IsComponentsV2,
  components: [separator(), menuContainer(open), separator(), container, separator()],
  allowedMentions: { parse: [] },
});

module.exports = { GESTION_OPTIONS, gestionMessage, renderGestionMenu };
