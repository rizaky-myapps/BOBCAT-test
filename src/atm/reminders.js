const { ContainerBuilder, MessageFlags, SectionBuilder, TextDisplayBuilder } = require('discord.js');
const AtmSession = require('../models/AtmSession');
const { CANCEL_NO_AGENTS, DISPATCH_CHECK_BEFORE, DISPATCH_REMINDER_BEFORE } = require('./constants');
const { cancelSession } = require('./lifecycle');
const { fetchRechercheChannel, getMinAgents, sessionLinkButton } = require('./service');
const { fetchCoAtmChannel } = require('./supervision');
const { toUnix } = require('../utils/date');
const { separator, textMessage } = require('../utils/v2');
const { logAction } = require('../utils/logger');
const EMOJI = require('../emoji');

const AFTER = { returnDocument: 'after' };

/** Ping du CO-ATM dans le salon CO-ATM : sa session n'est pas encore dispatchée. */
async function pingCoAtmForDispatch(client, session) {
  const ts = toUnix(session.scheduledAt);
  const message = textMessage(
    [
      `## ${EMOJI.DISPATCH_A_FAIRE} Session ATM à dispatcher`,
      `<@${session.creatorId}>, ta session prévue à <t:${ts}:t> (<t:${ts}:R>) n'est pas encore dispatchée : ${session.available.length} agent(s) disponible(s).`,
      `Fais ton dispatch avec le bouton ${EMOJI.BOUTON_GESTION} de la session → « Gestion du Dispatch ».`,
    ].join('\n'),
    { buttons: [sessionLinkButton(session)] },
  );
  const channel = await fetchCoAtmChannel(client);
  await channel.send({ ...message, allowedMentions: { users: [session.creatorId] } });
  logAction('Rappel', `CO-ATM ${session.creatorId} pingé pour faire le dispatch de la session ${session._id}`);
}

/** Message (sans mention) dans le salon CO-ATM : la session est annulée faute d'agents. */
async function notifyNoAgents(client, session) {
  const ts = toUnix(session.scheduledAt);
  const channel = await fetchCoAtmChannel(client);
  await channel.send(
    textMessage(
      [
        `## ${EMOJI.STATUT_ANNULEE} Session ATM annulée : manque d'agents`,
        `La session de <@${session.creatorId}> prévue le <t:${ts}:d> à <t:${ts}:t> est annulée : pas assez d'agents disponibles.`,
      ].join('\n'),
      { buttons: [sessionLinkButton(session)] },
    ),
  );
  logAction('Rappel', `Annulation de la session ${session._id} (manque d'agents) signalée dans le salon CO-ATM`);
}

/**
 * 30 min avant l'heure prévue, pour une session en attente pas encore dispatchée (appelé régulièrement) :
 * - assez d'agents disponibles pour commencer → le CO-ATM est pingé dans le salon CO-ATM pour faire son dispatch ;
 * - sinon → la session est annulée (manque d'agents) avec un message sans mention dans le salon CO-ATM.
 * Les sessions postées moins de 30 min avant leur heure ne sont pas concernées.
 */
async function checkDispatchDeadlines(client) {
  const now = Date.now();
  const due = await AtmSession.find({
    status: 'pending',
    dispatchCheckedAt: null,
    scheduledAt: { $lte: new Date(now + DISPATCH_CHECK_BEFORE) },
  });

  for (const candidate of due) {
    if (!candidate.messageId) continue;
    // Réservation atomique : la vérification n'est faite qu'une fois.
    const session = await AtmSession.findOneAndUpdate(
      { _id: candidate._id, status: 'pending', dispatchCheckedAt: null },
      { $set: { dispatchCheckedAt: new Date() } },
      AFTER,
    );
    if (!session) continue;

    const checkTime = session.scheduledAt.getTime() - DISPATCH_CHECK_BEFORE;
    const postedLate = session.createdAt && session.createdAt.getTime() > checkTime;
    if (session.dispatchedAt || postedLate || session.scheduledAt.getTime() <= now) continue;

    try {
      if (session.available.length >= getMinAgents(session)) {
        await pingCoAtmForDispatch(client, session);
      } else {
        const cancelled = await cancelSession(client, session._id, { reason: CANCEL_NO_AGENTS.value });
        if (cancelled) await notifyNoAgents(client, cancelled);
      }
    } catch (error) {
      console.error('[Sessions] Vérification du dispatching impossible :', error);
    }
  }
}

/**
 * 15 min avant l'heure prévue : rappel (ping) à tout le dispatch, CO-ATM compris, dans le salon RECHERCHE ATM
 * (BOBCAT_RECHERCHE_ATM_CHANNEL_ID ; à défaut, dans le salon de la session).
 * Pas de rappel pour une session postée moins de 15 min avant son heure.
 */
async function sendDispatchReminders(client) {
  const now = Date.now();
  const due = await AtmSession.find({
    status: 'pending',
    dispatchedAt: { $ne: null },
    reminderSentAt: null,
    scheduledAt: { $lte: new Date(now + DISPATCH_REMINDER_BEFORE) },
  });

  for (const candidate of due) {
    const session = await AtmSession.findOneAndUpdate(
      { _id: candidate._id, status: 'pending', reminderSentAt: null },
      { $set: { reminderSentAt: new Date() } },
      AFTER,
    );
    if (!session || session.scheduledAt.getTime() <= now) continue;
    const reminderTime = session.scheduledAt.getTime() - DISPATCH_REMINDER_BEFORE;
    if (session.createdAt && session.createdAt.getTime() > reminderTime) continue; // postée moins de 15 min avant

    const agents = session.dispatch.map((agent) => agent.userId);

    const ts = toUnix(session.scheduledAt);
    const message = textMessage(
      [
        `## ${EMOJI.RAPPEL} Rappel : session ATM <t:${ts}:R>`,
        `${agents.map((userId) => `<@${userId}>`).join(' ')}, vous êtes sur le dispatch de la session prévue à <t:${ts}:t>.`,
        "Rendez-vous au QG à l'heure indiquée.",
      ].join('\n'),
      { buttons: [sessionLinkButton(session)] },
    );
    try {
      const channel = await fetchRechercheChannel(client, session);
      await channel.send({ ...message, allowedMentions: { users: agents } });
      logAction('Rappel', `Rappel 15 min envoyé pour la session ${session._id} (${agents.length} agent(s))`);
    } catch (error) {
      console.error('[Sessions] Envoi du rappel impossible :', error);
    }
  }
}

/**
 * Prévient (ping) dans le salon RECHERCHE ATM les agents qui viennent d'être dispatchés sur la session
 * (pas pour les agents gérés à la main). Renvoie le message envoyé, ou null.
 */
async function notifyDispatchedAgents(client, session, userIds) {
  if (!userIds.length) return null;
  const ts = toUnix(session.scheduledAt);
  const mentions = userIds.map((userId) => `<@${userId}>`).join(', ');
  const text =
    userIds.length > 1
      ? `${mentions}, vous avez été dispatchés sur la session ATM du <t:${ts}:d> à <t:${ts}:t> (<t:${ts}:R>).`
      : `${mentions}, tu as été dispatché sur la session ATM du <t:${ts}:d> à <t:${ts}:t> (<t:${ts}:R>).`;
  // Bouton-lien « Voir la session » en haut à droite du message.
  const container = new ContainerBuilder().addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(['## Dispatch : session ATM', text].join('\n')))
      .setButtonAccessory(sessionLinkButton(session)),
  );
  try {
    const channel = await fetchRechercheChannel(client, session);
    const sent = await channel.send({
      flags: MessageFlags.IsComponentsV2,
      components: [separator(), container, separator()],
      allowedMentions: { users: userIds },
    });
    logAction('Dispatch', `Agents prévenus de leur dispatch sur la session ${session._id} : ${userIds.join(', ')} (${sent.url})`);
    return sent;
  } catch (error) {
    console.error('[Sessions] Envoi du message de dispatch impossible :', error);
    return null;
  }
}

module.exports = { checkDispatchDeadlines, notifyDispatchedAgents, sendDispatchReminders };
