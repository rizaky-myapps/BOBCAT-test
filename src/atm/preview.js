const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags } = require('discord.js');
const { buildMainContainer } = require('./message');
const {
  buildDispatch,
  getConfirmedSupervisorId,
  getManualAgents,
  getPingMention,
  isManualFull,
  shouldPing,
  needsSupervisor,
  resolveVehicle,
} = require('./service');
const { buildDatePickerRows } = require('./datePicker');
const { toUnix } = require('../utils/date');
const { separator, textMessage } = require('../utils/v2');
const EMOJI = require('../emoji');

/** Une demande de supervision attend-elle la réponse du superviseur ? */
const isRequestPending = (draft) => draft.supervisorRequest?.status === 'pending';

/**
 * Toutes les informations nécessaires à l'envoi sont-elles renseignées ?
 * Si le créateur n'a pas le rôle CO ATM, le superviseur doit avoir validé sa présence.
 * Agents choisis à la main : le conducteur doit être choisi.
 */
function isDraftComplete(draft, guild) {
  const infoComplete = Boolean(
    draft.scheduledAt && draft.tenue && draft.radio && resolveVehicle(draft.vehicle, draft.plate),
  );
  const manualComplete = !draft.manualAgents?.length || Boolean(draft.manualDriverId);
  return infoComplete && manualComplete && (!needsSupervisor(guild, draft) || Boolean(getConfirmedSupervisorId(draft)));
}

/** Agents choisis à la main, affichés dans l'aperçu (avec leur rôle une fois le conducteur choisi). */
const previewAgents = (draft) =>
  draft.manualDriverId ? getManualAgents(draft) : (draft.manualAgents ?? []).map((userId) => ({ userId }));

/**
 * Aperçu (éphémère) du message qui sera envoyé par /atm.
 * La liste des agents disponibles est remplacée par les boutons de configuration.
 * @param {import('../models/AtmDraft')} draft
 * @param {import('discord.js').Guild} guild Serveur (rôles du créateur et logos des agents)
 * @param {{ picker?: { day?: string, hour?: string, minute?: string } }} [options]
 *   picker : les boutons sont remplacés par le choix de la date et de l'heure (choix déjà faits).
 */
function renderPreview(draft, guild, { picker } = {}) {
  const id = draft._id.toString();
  const supervisorId = needsSupervisor(guild, draft) ? draft.supervisorId : null;
  const locked = isRequestPending(draft);

  const main = buildMainContainer(
    {
      scheduledAt: draft.scheduledAt,
      radio: draft.radio,
      tenue: draft.tenue,
      vehicle: draft.vehicle ? resolveVehicle(draft.vehicle, draft.plate) : null,
      pingMention: shouldPing(draft) ? getPingMention() : null,
      status: 'pending',
      dispatch: buildDispatch(guild, draft.userId, supervisorId, previewAgents(draft)),
    },
    { manageCustomId: 'atm:manage:preview', manageDisabled: true },
  );

  const withSupervisor = needsSupervisor(guild, draft);
  const accepted = Boolean(getConfirmedSupervisorId(draft));
  const row = (...buttons) => new ActionRowBuilder().addComponents(buttons);
  const button = (action, style, emoji, label) =>
    new ButtonBuilder().setCustomId(`atm:${action}:${id}`).setStyle(style).setEmoji(emoji).setLabel(label);

  // La date et l'heure se choisissent en premier (elles déterminent les radios et véhicules disponibles).
  // Tant que le superviseur n'a pas répondu, les informations ne sont pas modifiables.
  const noDate = !draft.scheduledAt;
  const rows = [
    row(button('date', ButtonStyle.Secondary, EMOJI.BOUTON_DATE, "Choisir la date et l'heure").setDisabled(locked)),
    row(button('info', ButtonStyle.Secondary, EMOJI.BOUTON_INFORMATIONS, 'Informations générales').setDisabled(locked || noDate)),
  ];
  // Uniquement pour les membres sans le rôle CO ATM ; plus modifiable une fois la présence validée.
  if (withSupervisor) {
    rows.push(
      row(button('sup', ButtonStyle.Secondary, EMOJI.BOUTON_SUPERVISEUR, 'Sélectionner un superviseur').setDisabled(locked || accepted || noDate)),
    );
  }
  // Dispatch à la main (avant de poster), puis choix du conducteur : Discord ne permet pas d'enchaîner deux modals.
  rows.push(row(button('manual', ButtonStyle.Secondary, EMOJI.BOUTON_AGENTS_A_LA_MAIN, 'Gérer les agents à la main').setDisabled(locked || noDate)));
  if (draft.manualAgents?.length && !draft.manualDriverId) {
    rows.push(row(button('mdriver', ButtonStyle.Primary, EMOJI.BOUTON_CONDUCTEUR, 'Choisir le conducteur').setDisabled(locked)));
  }
  // 3 agents ou plus choisis à la main : ping retiré automatiquement, bouton grisé.
  const ping = shouldPing(draft);
  rows.push(
    row(
      button(
        'ping',
        ping ? ButtonStyle.Success : ButtonStyle.Danger,
        ping ? EMOJI.BOUTON_PING_OUI : EMOJI.BOUTON_PING_NON,
        `Ping les agents : ${ping ? 'Oui' : 'Non'}`,
      ).setDisabled(isManualFull(draft)),
      button('send', ButtonStyle.Primary, EMOJI.BOUTON_POSTER, 'Poster la session').setDisabled(!isDraftComplete(draft, guild)),
    ),
  );

  const actions = new ContainerBuilder().addActionRowComponents(picker ? buildDatePickerRows(id, picker) : rows);

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [separator(), main, actions, separator()],
    allowedMentions: { parse: [] },
  };
}

/** Confirmation avant de poster une session qui commence dans moins de 10 minutes. */
function renderSendConfirm(draft) {
  const id = draft._id.toString();
  return textMessage(`Tu es sûr que tu veux faire une session <t:${toUnix(draft.scheduledAt)}:R> ?`, {
    buttons: [
      new ButtonBuilder().setCustomId(`atm:sendok:${id}`).setStyle(ButtonStyle.Success).setLabel("Oui, j'en suis sûr !"),
      new ButtonBuilder().setCustomId(`atm:date:${id}`).setStyle(ButtonStyle.Secondary).setLabel("Non, changer la date et l'heure"),
    ],
  });
}

module.exports = { renderPreview, renderSendConfirm, isDraftComplete, isRequestPending };
