const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SectionBuilder,
  TextDisplayBuilder,
} = require('discord.js');
const PdsAtm = require('../models/PdsAtm');
const { config } = require('../config');
const { PDS_CROP_RATIO, STANDALONE_PDS_EDIT_WINDOW, roleEmojis } = require('./constants');
const { isNewcomer } = require('./experience');
const { canManageSession, findSession, hasRole, sessionUrl } = require('./service');
const { deleteImage, uploadImageFromUrl } = require('../services/cloudinary');
const { dayKey, formatDate } = require('../utils/date');
const { logAction } = require('../utils/logger');
const { PRIORITY, enqueueInBackground } = require('../utils/queue');
const EMOJI = require('../emoji');

/**
 * "[22] • Yvick Waler" à partir du surnom Discord ("[22] Yvick Waler", "22 | Yvick Waler",
 * "Yvick Waler [22]"…). Sans numéro trouvé, le surnom est affiché tel quel.
 */
function formatAgentName(nickname) {
  const leading = /^\s*[[(]?\s*(\d{1,4})\s*[\])]?\s*[-|•·:.]?\s*(.+?)\s*$/.exec(nickname);
  if (leading) return `[${leading[1]}] • ${leading[2]}`;
  const trailing = /^\s*(.+?)\s*[-|•·]?\s*[[(]\s*(\d{1,4})\s*[\])]\s*$/.exec(nickname);
  if (trailing) return `[${trailing[2]}] • ${trailing[1]}`;
  return nickname.trim();
}

/**
 * Agents de la session (texte, sans mention), d'après leur surnom sur le serveur, avec leurs logos comme dans le
 * dispatch : 🆕 première session ATM (en premier), 🛡️ CO-ATM, 🧳 superviseur, 🚙 conducteur, 🏍️ U2R, 🔫 fusil à pompe
 * (en dernier).
 */
function buildAgentLabels(guild, session) {
  return session.dispatch.map((agent) => {
    const member = guild.members.cache.get(agent.userId);
    const name = formatAgentName(member?.nickname ?? member?.displayName ?? agent.userId);
    const emojis = roleEmojis(agent.roles, { newcomer: isNewcomer(session.guildId, agent.userId) });
    return emojis.length ? `${name} ${emojis.join(' ')}` : name;
  });
}

/**
 * Agents d'une PDS faite sans session (« Remplissage unique sans session » de /atm), d'après leur surnom sur le serveur. Celui qui poste la PDS
 * est en premier avec le logo du CO-ATM (🛡️), comme dans une session ; logos 🆕 (première session ATM) et
 * 🔫 (rôle fusil à pompe).
 */
function buildMemberLabels(guild, userIds, chiefId) {
  const ordered = [chiefId, ...userIds.filter((userId) => userId !== chiefId)];
  return ordered.map((userId) => {
    const member = guild.members.cache.get(userId);
    const name = formatAgentName(member?.nickname ?? member?.displayName ?? userId);
    const roles = [...(userId === chiefId ? ['chef'] : []), ...(hasRole(member, config.roles.fusilAPompe) ? ['pompe'] : [])];
    const emojis = roleEmojis(roles, { newcomer: isNewcomer(guild.id, userId) });
    return emojis.length ? `${name} ${emojis.join(' ')}` : name;
  });
}

/**
 * Peut-on modifier / supprimer cette PDS ? PDS d'une session : CO-ATM de la session, son superviseur et Direction ;
 * PDS sans session : son auteur et la Direction.
 */
function canManagePds(interaction, pds, session) {
  if (session) return canManageSession(interaction, session);
  return interaction.user.id === pds.createdBy || hasRole(interaction.member, config.roles.direction);
}

/**
 * La PDS sans session peut-elle encore être modifiée (✏️) ? Pendant 15 min après sa création.
 */
const isStandaloneEditable = (pds) =>
  !pds.editLockedAt && Date.now() - (pds.createdAt ?? new Date()).getTime() < STANDALONE_PDS_EDIT_WINDOW;

/**
 * Message (Components V2) d'une PDS ATM.
 * PDS d'une session : immatriculation et lien vers la session ; le bouton ✏️ n'est utilisable que tant que la
 * session est en cours. PDS sans session (« Remplissage unique sans session » de /atm) : véhicule (« PLAQUE - NOM ») sous la
 * date, bouton grisé « Remplissage unique sans session » à la place du lien vers la session, ✏️ utilisable pendant 15 min.
 */
function renderPdsMessage(pds, session) {
  const editable = session ? session.status === 'in_progress' : isStandaloneEditable(pds);
  const date = session ? session.scheduledAt : (pds.createdAt ?? new Date());

  const container = new ContainerBuilder()
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent("- **__Emplacement de l'ATM :__**"))
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(`pds:edit:${pds._id}`)
            .setStyle(ButtonStyle.Secondary)
            .setEmoji(EMOJI.BOUTON_MODIFIER_PDS)
            .setDisabled(!editable),
        ),
    )
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(pds.image.url)),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          session ? `- **__Immatriculation :__** \`${session.vehicle}\`` : null,
          '- **__Agents :__**',
          ...pds.agents.map((agent) => `> - ${agent}`),
          `- **__Mallettes :__** \`${pds.mallettes}\``,
          `- **__Date :__** \`${formatDate(date, config.timezone)}\``,
          !session && pds.vehicle ? `- **__Véhicule :__** \`${pds.vehicle}\`` : null,
        ]
          .filter(Boolean)
          .join('\n'),
      ),
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`pds:num:${pds._id}`)
          .setStyle(ButtonStyle.Secondary)
          .setLabel(String(pds.number).padStart(2, '0'))
          .setDisabled(true),
        session
          ? new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Session ATM').setURL(sessionUrl(session))
          : new ButtonBuilder().setCustomId(`pds:nosession:${pds._id}`).setStyle(ButtonStyle.Secondary).setLabel('Remplissage unique sans session').setDisabled(true),
      ),
    );

  return { flags: MessageFlags.IsComponentsV2, components: [container], allowedMentions: { parse: [] } };
}

/**
 * Photos des PDS : rognées au format 1:1, centrées (la croix de la carte reste au centre), sans redimensionnement,
 * en excluant le HUD de la carte.
 */
const squareCrop = (attachment) => ({
  squareCrop: true,
  cropRatio: PDS_CROP_RATIO,
  width: attachment.width,
  height: attachment.height,
});

async function fetchPdsChannel(client) {
  const channelId = config.channels.pdsAtm;
  if (!channelId) throw new Error("le salon des PDS ATM n'est pas configuré (`BOBCAT_PDS_ATM_CHANNEL_ID` dans le .env)");
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased() || !channel.isSendable?.()) {
    throw new Error(`le salon des PDS ATM (${channelId}) est introuvable ou inaccessible au bot`);
  }
  return channel;
}

/** Dossier Cloudinary des photos d'une PDS. */
const pdsFolder = (sessionId) => `pds/${sessionId ?? 'hors-session'}`;

/**
 * Crée une PDS : photo envoyée sur Cloudinary, numéro du jour, message dans BOBCAT_PDS_ATM_CHANNEL_ID.
 * Le numéro repart à 1 chaque jour ; le jour est celui de la session (une session commencée à 23h
 * et finie à 1h compte pour le jour où elle a commencé), ou le jour même pour une PDS sans session.
 * @param {{ session?: object|null, agentIds?: string[], vehicle?: string|null, mallettes: number, attachment: object }} params
 *   session : PDS de la session (agents du dispatch) ; sinon agentIds : agents choisis (« Remplissage unique sans session » de /atm), celui qui poste
 *   la PDS étant ajouté en premier comme CO-ATM, et vehicle : « PLAQUE - NOM ».
 */
async function createPds(interaction, { session = null, agentIds = [], vehicle = null, mallettes, attachment }) {
  const channel = await fetchPdsChannel(interaction.client);
  const image = await uploadImageFromUrl(attachment.url, pdsFolder(session?._id), squareCrop(attachment));
  const key = dayKey(session ? session.scheduledAt : new Date(), config.timezone);
  const guildId = session?.guildId ?? interaction.guildId;
  const agents = session
    ? buildAgentLabels(interaction.guild, session)
    : buildMemberLabels(interaction.guild, agentIds, interaction.user.id);

  let pds = null;
  try {
    for (let attempt = 0; !pds; attempt += 1) {
      // Plus grand numéro du jour + 1 (pas le nombre de PDS : une PDS a pu être supprimée).
      const sameDay = await PdsAtm.find({ guildId, dayKey: key });
      const number = Math.max(0, ...sameDay.map((other) => other.number)) + 1;
      try {
        pds = await PdsAtm.create({
          guildId,
          sessionId: session?._id ?? null,
          number,
          dayKey: key,
          mallettes,
          image,
          agents,
          vehicle: session ? null : vehicle,
          createdBy: interaction.user.id,
        });
      } catch (error) {
        if (error.code !== 11000 || attempt >= 4) throw error; // numéro pris en même temps : on réessaie
      }
    }
    const message = await channel.send(renderPdsMessage(pds, session));
    pds.channelId = channel.id;
    pds.messageId = message.id;
    await pds.save();
    logAction('BDD', `Création dans ATM-PDS : PDS ${pds._id}`);
    logAction('PDS', `PDS n°${pds.number} créée par ${interaction.user.id} (${session ? `session ${session._id}` : 'sans session'}, ${mallettes} mallette(s)) : ${message.url}`);
    return { pds, message };
  } catch (error) {
    if (pds) {
      await pds.deleteOne().catch(() => null);
      logAction('BDD', `Suppression dans ATM-PDS : PDS ${pds._id} (envoi impossible)`);
    }
    await deleteImage(image.publicId).catch(() => null);
    throw error;
  }
}

/** Remplace la photo d'une PDS (l'ancienne est supprimée de Cloudinary). */
async function replacePdsImage(pds, attachment) {
  const image = await uploadImageFromUrl(attachment.url, pdsFolder(pds.sessionId), squareCrop(attachment));
  const previous = pds.image.publicId;
  pds.image = image;
  await deleteImage(previous).catch((error) => console.error('[Cloudinary] Suppression impossible :', error));
}

/**
 * Supprime une PDS : sa photo sur Cloudinary et son message dans le salon des PDS
 * (le document est supprimé de la base par l'appelant).
 */
async function deletePdsContent(client, pds) {
  await deleteImage(pds.image.publicId).catch((error) => console.error('[Cloudinary] Suppression impossible :', error));
  if (pds.channelId && pds.messageId) {
    try {
      const channel = await client.channels.fetch(pds.channelId);
      await channel.messages.delete(pds.messageId);
      logAction('PDS', `Message de la PDS n°${pds.number} supprimé (${pds.messageId})`);
    } catch (error) {
      console.error('[PDS] Suppression du message impossible :', error);
    }
  }
}

/**
 * Renumérote les PDS d'un jour après une suppression : 01, 02, 04, 05 → 01, 02, 03, 04 (base et messages).
 * Par ordre croissant, pour ne jamais prendre un numéro encore utilisé.
 */
async function renumberDayPds(client, guildId, dayKey) {
  const all = await PdsAtm.find({ guildId, dayKey });
  all.sort((a, b) => a.number - b.number);
  const sessions = new Map();
  for (const [index, pds] of all.entries()) {
    const number = index + 1;
    if (pds.number === number) continue;
    const before = pds.number;
    const updated = await PdsAtm.findOneAndUpdate({ _id: pds._id }, { $set: { number } }, { returnDocument: 'after' });
    if (!updated) continue;
    logAction('PDS', `PDS n°${String(before).padStart(2, '0')} → n°${String(number).padStart(2, '0')} (${dayKey})`);
    if (!updated.channelId || !updated.messageId) continue;
    try {
      const sessionKey = updated.sessionId ? String(updated.sessionId) : null;
      if (sessionKey && !sessions.has(sessionKey)) sessions.set(sessionKey, await findSession(sessionKey));
      const session = sessionKey ? sessions.get(sessionKey) : null;
      if (sessionKey && !session) continue;
      const channel = await client.channels.fetch(updated.channelId);
      await channel.messages.edit(updated.messageId, renderPdsMessage(updated, session));
    } catch (error) {
      if (error.code !== 10008) console.error('[PDS] Mise à jour du numéro impossible :', error);
    }
  }
}

/** Après la suppression d'une PDS : renumérotation des PDS du même jour (file des actions, priorité 4). */
const scheduleRenumber = (client, deleted) =>
  enqueueInBackground(PRIORITY.RENUMBER, `Renuméroter les PDS du ${deleted.dayKey}`, () =>
    renumberDayPds(client, deleted.guildId, deleted.dayKey),
  );

/** Met à jour les messages des PDS d'une session (ex : ✏️ désactivé quand la session est terminée). */
async function refreshSessionPds(client, session) {
  for (const pds of await PdsAtm.find({ sessionId: session._id })) {
    if (!pds.channelId || !pds.messageId) continue;
    try {
      const channel = await client.channels.fetch(pds.channelId);
      await channel.messages.edit(pds.messageId, renderPdsMessage(pds, session));
    } catch (error) {
      console.error('[PDS] Mise à jour du message impossible :', error);
    }
  }
}

/** PDS sans session dont le ✏️ est en cours de grisage (évite de l'ajouter deux fois à la file). */
const pendingLocks = new Set();

/**
 * Grise le ✏️ des PDS sans session créées il y a plus de 15 min (appelé régulièrement ; file des actions,
 * priorité 5).
 */
async function lockStandalonePdsEdits(client) {
  const due = await PdsAtm.find({
    sessionId: null,
    editLockedAt: null,
    createdAt: { $lte: new Date(Date.now() - STANDALONE_PDS_EDIT_WINDOW) },
  });
  for (const pds of due) {
    const id = String(pds._id);
    if (pendingLocks.has(id)) continue;
    pendingLocks.add(id);
    enqueueInBackground(PRIORITY.CLEANUP, `Griser le ✏️ de la PDS n°${pds.number} (15 min)`, async () => {
      try {
        const locked = await PdsAtm.findOneAndUpdate({ _id: pds._id, editLockedAt: null }, { $set: { editLockedAt: new Date() } }, { returnDocument: 'after' });
        if (!locked?.channelId || !locked.messageId) return;
        const channel = await client.channels.fetch(locked.channelId);
        await channel.messages.edit(locked.messageId, renderPdsMessage(locked, null));
        logAction('PDS', `✏️ de la PDS n°${locked.number} (sans session) grisé : 15 min écoulées`);
      } catch (error) {
        if (error.code !== 10008) console.error('[PDS] Grisage du ✏️ impossible :', error);
      } finally {
        pendingLocks.delete(id);
      }
    });
  }
}

module.exports = { canManagePds, isStandaloneEditable, lockStandalonePdsEdits, renumberDayPds, scheduleRenumber, formatAgentName, renderPdsMessage, createPds, replacePdsImage, refreshSessionPds, deletePdsContent };
