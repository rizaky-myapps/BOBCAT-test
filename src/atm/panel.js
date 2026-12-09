const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  TextDisplayBuilder,
} = require('discord.js');
const PdsAtm = require('../models/PdsAtm');
const { config } = require('../config');
const { STATUSES, VEHICLE_CAPACITY, findLabel } = require('./constants');
const { dayKey, toUnix } = require('../utils/date');
const { separator } = require('../utils/v2');
const EMOJI = require('../emoji');

const button = (customId, style, emoji, label) =>
  new ButtonBuilder().setCustomId(customId).setStyle(style).setEmoji(emoji).setLabel(label);
const labelButton = (customId, style, label) => new ButtonBuilder().setCustomId(customId).setStyle(style).setLabel(label);
const row = (...buttons) => new ActionRowBuilder().addComponents(buttons);

/**
 * Panneau de gestion (éphémère) ouvert par le bouton ⚙️ d'une session postée.
 * - En attente : 🛑 (annuler), Modifier les informations, Gestion du Dispatch (avant le dispatching),
 *   Remplacer / Retirer / Ajouter un agent et Conducteur / U2R (après le dispatching), Commencer la session
 * - En cours : 🛑 (terminer), Nouvelle PDS, Voir les PDS de la session
 * @param {import('../models/AtmSession')} session
 * @param {string} [notice] Message affiché sous le résumé (retour d'une action).
 */
async function renderSessionPanel(session, notice) {
  const id = session._id.toString();
  const ts = toUnix(session.scheduledAt);
  const inProgress = session.status === 'in_progress';

  // ATM remplis le jour de la session (même compteur que le numéro des PDS) et sur la session.
  const [today, onSession] = await Promise.all([
    PdsAtm.countDocuments({ guildId: session.guildId, dayKey: dayKey(session.scheduledAt, config.timezone) }),
    inProgress ? PdsAtm.countDocuments({ sessionId: session._id }) : 0,
  ]);

  const lines = [
    `> **Date :** <t:${ts}:d> à <t:${ts}:t> (<t:${ts}:R>)`,
    `> **Statut :** \`${findLabel(STATUSES, session.status)}\``,
    `> **Nombre d'ATM remplis aujourd'hui :** \`${today}\``,
  ];
  if (inProgress) lines.push(`> **Nombre d'ATM remplis sur la session :** \`${onSession}\``);
  if (notice) lines.push('', notice);

  // 🛑 : annule la session avant son début, la termine pendant (avec double vérification).
  const close = new ButtonBuilder()
    .setCustomId(inProgress ? `atm:pfinish:${id}` : `atm:pcancel:${id}:panel`)
    .setStyle(ButtonStyle.Danger)
    .setEmoji(EMOJI.BOUTON_STOP);

  const container = new ContainerBuilder().addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
      .setButtonAccessory(close),
  );

  if (inProgress) {
    container.addActionRowComponents(
      row(
        button(`atm:ppds:${id}`, ButtonStyle.Secondary, EMOJI.BOUTON_NOUVELLE_PDS, 'Nouvelle PDS'),
        labelButton(`atm:ppdslist:${id}`, ButtonStyle.Secondary, 'Voir les PDS de la session'),
      ),
    );
  } else {
    // « Gestion du Dispatch » : premier dispatching à partir des votes. Ensuite, un bouton par action.
    const first = [labelButton(`atm:pinfo:${id}`, ButtonStyle.Secondary, 'Modifier les informations')];
    if (!session.dispatchedAt) first.push(labelButton(`atm:pdispatch:${id}`, ButtonStyle.Secondary, 'Gestion du Dispatch'));
    container.addActionRowComponents(row(...first));
    if (session.dispatchedAt) {
      const agents = session.dispatch.filter((agent) => agent.userId !== session.creatorId && agent.userId !== session.supervisorId);
      const maxAgents = VEHICLE_CAPACITY - (session.supervisorId ? 2 : 1) + 1;
      container.addActionRowComponents(
        row(
          labelButton(`atm:prepl:${id}`, ButtonStyle.Secondary, 'Remplacer un agent').setDisabled(!agents.length),
          labelButton(`atm:pretire:${id}`, ButtonStyle.Secondary, 'Retirer un agent').setDisabled(!agents.length),
          labelButton(`atm:padd:${id}`, ButtonStyle.Secondary, 'Ajouter un agent').setDisabled(agents.length >= maxAgents),
          labelButton(`atm:proles:${id}`, ButtonStyle.Secondary, 'Conducteur / U2R').setDisabled(!agents.length),
        ),
      );
    }
    // Dispatching en plusieurs étapes : Discord ne permet pas d'enchaîner deux modals.
    if (session.pendingDispatch?.length) {
      container.addActionRowComponents(
        row(button(`atm:pdriver:${id}`, ButtonStyle.Primary, EMOJI.BOUTON_CONDUCTEUR, 'Choisir le conducteur')),
      );
    }
    container.addActionRowComponents(row(labelButton(`atm:pstart:${id}`, ButtonStyle.Success, 'Commencer la session')));
  }

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [separator(), container, separator()],
    allowedMentions: { parse: [] },
  };
}

const CONFIRMS = {
  cancel: (id, source) => ({
    text: `## ${EMOJI.ATTENTION} Annuler la session ATM ?\nTu devras ensuite indiquer la raison de l'annulation. Cette action est définitive.`,
    button: button(`atm:pcancelok:${id}:${source}`, ButtonStyle.Danger, EMOJI.BOUTON_OUI_ANNULER, 'Oui, annuler la session'),
  }),
  finish: (id) => ({
    text: `## ${EMOJI.ATTENTION} Terminer la session ATM ?\nTous les boutons de la session et de ses PDS seront désactivés. Cette action est définitive.`,
    button: button(`atm:pfinishok:${id}`, ButtonStyle.Danger, EMOJI.BOUTON_OUI_TERMINER, 'Oui, terminer la session'),
  }),
  start: (id, source, session) => ({
    text: [
      `## ${EMOJI.ATTENTION} Commencer la session ATM ?`,
      'Les agents présents sur le dispatch sont-ils **tous autour de la table** ?',
      ...session.dispatch.map((agent) => `> - <@${agent.userId}>`),
    ].join('\n'),
    button: button(`atm:pstartok:${id}`, ButtonStyle.Success, EMOJI.BOUTON_OUI_COMMENCER, 'Oui, ils sont tous là'),
  }),
};

/**
 * Double vérification avant d'annuler, de terminer ou de commencer une session.
 * @param {'cancel'|'finish'|'start'} action
 * @param {string} [source] "panel" (panneau ⚙️) ou "check" (question du salon CO-ATM)
 */
function renderConfirm(session, action, source = 'panel') {
  const id = session._id.toString();
  const { text, button: confirm } = CONFIRMS[action](id, source, session);

  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(confirm, button(`atm:pback:${id}:${source}`, ButtonStyle.Secondary, EMOJI.BOUTON_RETOUR, 'Retour')),
    );

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [separator(), container, separator()],
    allowedMentions: { parse: [] },
  };
}

module.exports = { renderSessionPanel, renderConfirm };
