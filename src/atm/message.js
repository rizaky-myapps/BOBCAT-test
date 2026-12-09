const {
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  TextDisplayBuilder,
} = require('discord.js');
const {
  AGENT_ROLES,
  CANCELLED_ACCENT_COLOR,
  CLOSED_STATUSES,
  DISPATCH_MIN_LINES,
  MANUAL_FULL_AGENTS,
  RADIOS,
  STATUSES,
  TENUES,
  findLabel,
} = require('./constants');
const { toUnix } = require('../utils/date');
const { separator } = require('../utils/v2');
const EMOJI = require('../emoji');

/** Nombre max d'agents listés dans « Agent(s) disponible(s) » (limite de 4000 caractères par message). */
const MAX_AVAILABLE_SHOWN = 60;
/** Valeur affichée tant qu'une information n'est pas renseignée (aperçu). */
const EMPTY = '...';

/** Ordre des logos à côté d'un agent : celui du fusil à pompe toujours en dernier. */
const DISPATCH_EMOJI_ORDER = [
  ...AGENT_ROLES.filter((role) => role.value !== 'pompe'),
  ...AGENT_ROLES.filter((role) => role.value === 'pompe'),
];

function formatDispatchLines(dispatch) {
  const lines = dispatch.map((agent) => {
    const emojis = DISPATCH_EMOJI_ORDER.filter((role) => agent.roles.includes(role.value)).map((role) => role.emoji);
    return `> - <@${agent.userId}>${emojis.length ? ` ${emojis.join(' ')}` : ''}`;
  });
  while (lines.length < DISPATCH_MIN_LINES) lines.push(`> - ${EMPTY}`);
  return lines.join('\n');
}

function formatAvailableLines(available) {
  if (!available.length) return '> *Aucun agent disponible pour le moment.*';
  const lines = available.slice(0, MAX_AVAILABLE_SHOWN).map((userId) => `> - <@${userId}>`);
  if (available.length > MAX_AVAILABLE_SHOWN) {
    lines.push(`> - *… et ${available.length - MAX_AVAILABLE_SHOWN} autre(s)*`);
  }
  return lines.join('\n');
}

/**
 * Texte principal de la session.
 * @param {{ scheduledAt?: Date|null, radio?: string|null, tenue?: string|null, vehicle?: string|null,
 *   pingMention?: string|null, status: string, dispatch: object[] }} data
 */
function buildMainText(data) {
  const ts = data.scheduledAt ? toUnix(data.scheduledAt) : null;
  const code = (value) => `\`${value || EMPTY}\``;
  const radio = data.radio ? (RADIOS.find((item) => item.value === data.radio)?.short ?? data.radio) : null;
  const tenue = data.tenue ? findLabel(TENUES, data.tenue) : null;
  const legend = AGENT_ROLES.map((role) => `> ${role.emoji}﻿ ${role.label}`).join('\n');

  return [
    '# SESSION ATM',
    `Recherche d'agent pour un ravitaillement d'ATM.${data.pingMention ? ` ${data.pingMention}` : ''}`,
    "Ceux présent sur le dispatch, rendez-vous à l'heure indiquée au QG.",
    '',
    `> **Date :** ${ts ? `<t:${ts}:d>` : EMPTY}`,
    `> **Heure :** ${ts ? `<t:${ts}:t> <t:${ts}:R>` : EMPTY}`,
    '',
    '- **__Agents sur dispatch :__**',
    formatDispatchLines(data.dispatch),
    '',
    '- **__Informations :__**',
    `> **Radio :** ${code(radio)}`,
    `> **Tenue :** ${code(tenue)}`,
    `> **Véhicule :** ${code(data.vehicle)}`,
    `> **Statut :** ${code(findLabel(STATUSES, data.status))}`,
    '',
    '- **__Légende :__**',
    legend,
  ].join('\n');
}

/**
 * Container principal (texte + bouton ⚙️ en haut à droite), partagé par le message et l'aperçu.
 * @param {Parameters<typeof buildMainText>[0]} data
 * @param {{ manageCustomId: string, manageDisabled?: boolean, accentColor?: number|null }} options
 *   custom_id et état du bouton ⚙️, couleur du liseré
 */
function buildMainContainer(data, { manageCustomId, manageDisabled = false, accentColor = null }) {
  const container = new ContainerBuilder();
  if (accentColor) container.setAccentColor(accentColor);
  return container.addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(buildMainText(data)))
      .setButtonAccessory(
        new ButtonBuilder()
          .setCustomId(manageCustomId)
          .setStyle(ButtonStyle.Secondary)
          .setEmoji(EMOJI.BOUTON_GESTION)
          .setDisabled(manageDisabled),
      ),
  );
}

/**
 * Mentions autorisées : les personnes affichées dans le message (dispatch, disponibles)
 * et le rôle / @everyone du ping s'il est activé.
 */
function buildAllowedMentions(session) {
  const users = [
    ...new Set(
      [
        ...session.dispatch.map((agent) => agent.userId),
        ...session.available.slice(0, MAX_AVAILABLE_SHOWN),
      ].filter(Boolean),
    ),
  ].slice(0, 100);
  const roleId = /^<@&(\d+)>$/.exec(session.pingMention ?? '')?.[1];

  return {
    users,
    roles: roleId ? [roleId] : [],
    parse: session.pingMention === '@everyone' ? ['everyone'] : [],
  };
}

/**
 * Construit le message (Components V2) d'une session ATM publiée.
 * @param {import('../models/AtmSession')} session
 */
function renderSessionMessage(session) {
  const id = session._id.toString();
  // Session terminée ou annulée : tous les boutons sont désactivés, l'interface ne change pas.
  const closed = CLOSED_STATUSES.includes(session.status);
  const accentColor = session.status === 'cancelled' ? CANCELLED_ACCENT_COLOR : null;

  // --- Bloc « Agent(s) disponible(s) » + bouton « Je suis disponible » (inutilisable après le dispatching
  //     par les votes ou une fois la session commencée ; toujours utilisable si la session a été dispatchée
  //     à la main avant d'être postée, pour avoir des remplaçants) ---
  const votesOpen = !closed && session.status !== 'in_progress' && (!session.dispatchedAt || session.manualDispatch);
  const manualAgents = session.dispatch.filter(
    (agent) => agent.userId !== session.creatorId && agent.userId !== session.supervisorId,
  ).length;
  const fullNotice =
    votesOpen && session.manualDispatch && manualAgents >= MANUAL_FULL_AGENTS
      ? "-# La session est complète, mais tu peux quand même te déclarer disponible : si un agent n'est plus disponible, un remplaçant sera choisi parmi les agents disponibles.\n"
      : '';

  const availableContainer = new ContainerBuilder();
  if (accentColor) availableContainer.setAccentColor(accentColor);
  availableContainer.addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `## - Agent(s) disponible(s) :\n${fullNotice}${formatAvailableLines(session.available)}`,
        ),
      )
      .setButtonAccessory(
        new ButtonBuilder()
          .setCustomId(`atm:dispo:${id}`)
          .setStyle(ButtonStyle.Success)
          .setLabel('Je suis disponible')
          .setDisabled(!votesOpen),
      ),
  );

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [
      separator(),
      buildMainContainer(session, { manageCustomId: `atm:manage:${id}`, manageDisabled: closed, accentColor }),
      availableContainer,
      separator(),
    ],
    allowedMentions: buildAllowedMentions(session),
  };
}

module.exports = { buildMainContainer, renderSessionMessage };
