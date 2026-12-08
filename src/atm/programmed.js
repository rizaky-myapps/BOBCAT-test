const { ContainerBuilder, MessageFlags, TextDisplayBuilder } = require('discord.js');
const AtmSession = require('../models/AtmSession');
const { postSessionMessage } = require('./service');
const { toUnix } = require('../utils/date');
const { separator } = require('../utils/v2');
const { logAction } = require('../utils/logger');
const EMOJI = require('../emoji');

/*
 * La programmation des sessions a été retirée : une session est toujours postée tout de suite.
 * Ce module poste les sessions qui étaient encore programmées (enregistrées avant ce changement).
 */

const AFTER = { returnDocument: 'after' };

/** Rappel (salon CO-ATM) d'une ancienne session programmée, mis à jour sans ses boutons. */
function renderClosedReminder(session, finalLine) {
  const ts = toUnix(session.scheduledAt);
  const content = [
    `## ${EMOJI.STATUT_PROGRAMMEE} Session ATM programmée`,
    `<@${session.creatorId}>, ta session est prévue le <t:${ts}:d> à <t:${ts}:t>.`,
    '',
    finalLine,
  ].join('\n');
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [separator(), new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(content)), separator()],
    allowedMentions: { parse: [] },
  };
}

/** Met à jour le rappel du salon CO-ATM (s'il existe) : boutons retirés, lien vers la session postée. */
async function closeProgramReminder(client, session, finalLine) {
  const reminder = session.programReminder;
  if (!reminder?.channelId || !reminder.messageId) return;
  try {
    const channel = await client.channels.fetch(reminder.channelId);
    await channel.messages.edit(reminder.messageId, renderClosedReminder(session, finalLine));
  } catch (error) {
    console.error('[Programmation] Mise à jour du rappel impossible :', error);
  }
}

/** Poste tout de suite les sessions encore programmées (appelé régulièrement avec les autres tâches des sessions). */
async function publishProgrammedSessions(client) {
  const due = await AtmSession.find({ status: 'scheduled' });

  for (const candidate of due) {
    // Réservation atomique : la session n'est postée qu'une fois.
    const session = await AtmSession.findOneAndUpdate(
      { _id: candidate._id, status: 'scheduled' },
      { $set: { status: 'pending' } },
      AFTER,
    );
    if (!session) continue;
    try {
      const message = await postSessionMessage(client, session);
      logAction('Session', `Ancienne session programmée ${session._id} postée (programmation retirée) : ${message.url}`);
      await closeProgramReminder(client, session, `${EMOJI.ENVOI} **Session postée :** ${message.url}`);
    } catch (error) {
      console.error('[Programmation] Publication impossible, nouvel essai plus tard :', error);
      await AtmSession.findByIdAndUpdate(session._id, { $set: { status: 'scheduled' } });
    }
  }
}

module.exports = { publishProgrammedSessions };
