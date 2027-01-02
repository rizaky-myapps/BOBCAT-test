const { randomBytes } = require('node:crypto');
const { isValidObjectId } = require('mongoose');
const { ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const Vehicle = require('../models/Vehicle');
const AtmSession = require('../models/AtmSession');
const PdsAtm = require('../models/PdsAtm');
const { MAX_MALLETTES } = require('../atm/constants');
const { FIELDS, getUploadedFiles } = require('../atm/modals');
const {
  canManagePds,
  createPds,
  deletePdsContent,
  isStandaloneEditable,
  renderPdsMessage,
  replacePdsImage,
  scheduleRenumber,
} = require('../atm/pds');
const { findSession, getEmployeeIds, sessionUrl } = require('../atm/service');
const {
  STANDALONE_MAX_AGENTS,
  STANDALONE_PLATE_FIELD,
  STANDALONE_VEHICLE_NAME_FIELD,
  buildPdsEditModal,
  buildStandaloneVehicleModal,
  getStandaloneAgents,
} = require('../atm/sessionModals');
const { getPlateError, normalizePlate } = require('../gestion/vehicles');
const { normalizeSpaces } = require('../gestion/ui');
const { PRIORITY, enqueue } = require('../utils/queue');
const { ephemeralText, textMessage } = require('../utils/v2');
const { logAction, who } = require('../utils/logger');
const { logChange } = require('../utils/logs');
const { toUnix } = require('../utils/date');
const EMOJI = require('../emoji');

/** Message de refus : qui peut gérer cette PDS. */
const forbiddenMessage = (pds, action) =>
  pds.sessionId
    ? `${EMOJI.INTERDIT} Seuls le CO-ATM de la session, son superviseur et la direction peuvent ${action} cette PDS.`
    : `${EMOJI.INTERDIT} Seuls l'auteur de cette PDS et la direction peuvent ${action} cette PDS.`;

/**
 * Charge la PDS et sa session. PDS d'une session : CO-ATM de la session, son superviseur et direction, tant que la session est
 * en cours. PDS sans session (« Remplissage unique sans session » de /atm) : son auteur et la direction, pendant 15 min
 * après sa création.
 */
async function loadEditablePds(interaction, id) {
  const pds = isValidObjectId(id) ? await PdsAtm.findById(id) : null;
  const session = pds?.sessionId ? await findSession(String(pds.sessionId)) : null;

  let error = null;
  if (!pds || (pds.sessionId && !session)) error = `${EMOJI.ERREUR} Cette PDS est introuvable.`;
  else if (!canManagePds(interaction, pds, session)) error = forbiddenMessage(pds, 'modifier');
  else if (session && session.status !== 'in_progress') error = `${EMOJI.ERREUR} La session n'est plus active : la modification n'est pas possible.`;
  else if (!session && !isStandaloneEditable(pds)) error = `${EMOJI.ERREUR} Un remplissage unique sans session n'est modifiable que pendant les 15 minutes qui suivent son envoi.`;

  if (error) {
    await interaction.reply(ephemeralText(error));
    return null;
  }
  return { pds, session };
}

/** Bouton ✏️ : modifier la photo et le nombre de mallettes. */
async function handlePdsEditButton(interaction, [id]) {
  const loaded = await loadEditablePds(interaction, id);
  if (!loaded) return;
  return interaction.showModal(buildPdsEditModal(loaded.pds));
}

async function handlePdsEditModal(interaction, [id]) {
  const loaded = await loadEditablePds(interaction, id);
  if (!loaded) return;
  const { pds, session } = loaded;

  const mallettes = Number(interaction.fields.getStringSelectValues(FIELDS.mallettes)[0]);
  const [attachment] = getUploadedFiles(interaction, FIELDS.photo);
  if (!Number.isInteger(mallettes) || mallettes < 1 || mallettes > MAX_MALLETTES) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Nombre de mallettes invalide.`));
  }
  if (attachment && !attachment.contentType?.startsWith('image/')) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Le fichier envoyé doit être une image.`));
  }

  // L'envoi de la photo sur Cloudinary peut dépasser les 3 secondes accordées par Discord.
  await interaction.deferUpdate();
  try {
    if (attachment) await replacePdsImage(pds, attachment);
    pds.mallettes = mallettes;
    await pds.save();
    logAction('PDS', `PDS n°${pds.number} modifiée par ${who(interaction)} (${mallettes} mallette(s)${attachment ? ', nouvelle photo' : ''})`);
  } catch (error) {
    console.error('[PDS] Modification impossible :', error);
    return interaction.followUp(ephemeralText(`${EMOJI.ERREUR} Impossible de modifier la PDS : ${error.message}`));
  }

  // Relue en base : son numéro a pu changer entre-temps (renumérotation après une suppression).
  await interaction.editReply(renderPdsMessage((await PdsAtm.findById(pds._id)) ?? pds, session));
  return interaction.followUp(ephemeralText(`${EMOJI.SUCCES} PDS modifiée.`));
}

/** « Oui, supprimer la PDS » (menu contextuel « Supprimer la PDS ») : base de données, photo et message. */
async function handlePdsDeleteButton(interaction, [id]) {
  const pds = isValidObjectId(id) ? await PdsAtm.findById(id) : null;
  if (!pds) return interaction.update(textMessage(`${EMOJI.INFO} Cette PDS a déjà été supprimée.`));
  const session = pds.sessionId ? await findSession(String(pds.sessionId)) : null;
  if ((session || !pds.sessionId) && !canManagePds(interaction, pds, session)) {
    return interaction.reply(ephemeralText(forbiddenMessage(pds, 'supprimer')));
  }

  // Suppression atomique en base (évite une double suppression), puis photo et message.
  const deleted = await PdsAtm.findOneAndDelete({ _id: pds._id });
  if (!deleted) return interaction.update(textMessage(`${EMOJI.INFO} Cette PDS a déjà été supprimée.`));
  await interaction.deferUpdate();
  logAction('BDD', `Suppression dans ATM-PDS : PDS ${deleted._id} (n°${deleted.number}) par ${who(interaction)}`);
  logChange(interaction, `a supprimé la PDS n°${String(deleted.number).padStart(2, '0')}`, [
    session ? `> **Session :** ${sessionUrl(session)}` : '> **Remplissage unique sans session**',
    ...(deleted.createdAt ? [`> **Postée le :** <t:${toUnix(deleted.createdAt)}:f> par <@${deleted.createdBy}>`] : []),
  ]);
  await deletePdsContent(interaction.client, deleted);
  // Les PDS suivantes du même jour prennent le numéro libéré (priorité 4).
  scheduleRenumber(interaction.client, deleted);
  return interaction.editReply(textMessage(`${EMOJI.SUPPRESSION} PDS n°${String(deleted.number).padStart(2, '0')} supprimée.`));
}

/** « Annuler » : la PDS n'est pas supprimée. */
async function handlePdsDeleteCancel(interaction) {
  return interaction.update(textMessage(`${EMOJI.RETOUR} Suppression annulée.`));
}

/** PDS sans session en attente du nom du véhicule (plaque absente de la liste) : jeton → saisie, 15 min. */
const pendingStandalone = new Map();
const PENDING_TTL = 15 * 60_000;

/** Envoie la PDS sans session (file des actions, priorité 2) ; le message éphémère affiche le chargement puis le résultat. */
async function postStandalonePds(interaction, { agents, vehicle, mallettes, attachment }) {
  try {
    const { pds, message } = await enqueue(PRIORITY.POST, `Poster une PDS sans session (${who(interaction)})`, () =>
      createPds(interaction, { agentIds: agents, vehicle, mallettes, attachment }),
    );
    return interaction.editReply(textMessage(`${EMOJI.SUCCES} PDS n°${String(pds.number).padStart(2, '0')} postée : ${message.url}`));
  } catch (createError) {
    console.error('[PDS] Création impossible :', createError);
    return interaction.editReply(textMessage(`${EMOJI.ERREUR} Impossible d'envoyer la PDS : ${createError.message}`));
  }
}

/**
 * Validation du modal « Remplissage unique sans session » de /atm (PDS sans session) : agents (jusqu'à 3 employés, en plus de celui
 * qui poste, CO-ATM), plaque du véhicule, mallettes, photo. Plaque de la liste des véhicules : « PLAQUE - NOM » ; sinon le
 * nom du véhicule est demandé (bouton, puis modal) avant l'envoi.
 * Chargement affiché le temps que la PDS se poste (file des actions, priorité 2).
 */
async function handleStandalonePdsModal(interaction) {
  const agents = getStandaloneAgents(interaction);
  const plate = normalizePlate(interaction.fields.getTextInputValue(STANDALONE_PLATE_FIELD));
  const mallettes = Number(interaction.fields.getStringSelectValues(FIELDS.mallettes)[0]);
  const [attachment] = getUploadedFiles(interaction, FIELDS.photo);
  const employees = getEmployeeIds(interaction.guild, [interaction.user.id]);

  let error = getPlateError(plate);
  if (error) error = error.replace('La plaque', 'La plaque du véhicule');
  else if (agents.length > STANDALONE_MAX_AGENTS) {
    error = `${EMOJI.ERREUR} Sélectionne au maximum ${STANDALONE_MAX_AGENTS} agents (tu es ajouté automatiquement comme CO-ATM).`;
  }
  else if (agents.some((userId) => !employees.includes(userId))) error = `${EMOJI.ERREUR} Les agents doivent avoir le rôle employés.`;
  else if (!Number.isInteger(mallettes) || mallettes < 1 || mallettes > MAX_MALLETTES) error = `${EMOJI.ERREUR} Nombre de mallettes invalide.`;
  else if (!attachment?.contentType?.startsWith('image/')) error = `${EMOJI.ERREUR} Ajoute une photo (image) de l'emplacement de l'ATM.`;
  if (error) return interaction.reply(ephemeralText(`${error}\nLa PDS n'a pas été envoyée.`));

  const known = await Vehicle.findOne({ guildId: interaction.guildId, plate });
  if (!known) {
    // Plaque absente de la liste : nom du véhicule demandé (bouton → modal), la saisie est gardée 15 min.
    const token = randomBytes(6).toString('hex');
    pendingStandalone.set(token, { userId: interaction.user.id, agents, plate, mallettes, attachment, expiresAt: Date.now() + PENDING_TTL });
    setTimeout(() => pendingStandalone.delete(token), PENDING_TTL).unref?.();
    const message = textMessage(
      `${EMOJI.INFO} La plaque \`${plate}\` n'est pas dans la liste des véhicules : indique le nom du véhicule pour envoyer la PDS.`,
      { buttons: [new ButtonBuilder().setCustomId(`pdsatm:veh:${token}`).setStyle(ButtonStyle.Primary).setLabel('Indiquer le nom du véhicule')] },
    );
    return interaction.reply({ ...message, flags: message.flags | MessageFlags.Ephemeral });
  }
  await interaction.reply(ephemeralText(`${EMOJI.ATTENTE} Envoi de la PDS en cours…`));
  return postStandalonePds(interaction, { agents, vehicle: `${plate} - ${known.name}`, mallettes, attachment });
}

/** PDS en attente du nom du véhicule, pour celui qui l'a remplie ; répond (et renvoie null) si elle a expiré. */
async function loadPendingStandalone(interaction, token) {
  const pending = pendingStandalone.get(token);
  if (!pending || pending.expiresAt < Date.now() || pending.userId !== interaction.user.id) {
    await interaction.update(textMessage(`${EMOJI.EXPIRE} Cette PDS a expiré : recommence avec /atm → « Remplissage unique sans session ».`));
    return null;
  }
  return pending;
}

/** « Indiquer le nom du véhicule » : modal avec le nom du véhicule. */
async function handleStandaloneVehicleButton(interaction, [token]) {
  const pending = await loadPendingStandalone(interaction, token);
  if (!pending) return;
  return interaction.showModal(buildStandaloneVehicleModal(`pdsatm:vehsub:${token}`, pending.plate));
}

/** Nom du véhicule indiqué : la PDS est envoyée avec « PLAQUE - NOM ». */
async function handleStandaloneVehicleModal(interaction, [token]) {
  const pending = await loadPendingStandalone(interaction, token);
  if (!pending) return;
  const name = normalizeSpaces(interaction.fields.getTextInputValue(STANDALONE_VEHICLE_NAME_FIELD));
  if (!name) return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Indique le nom du véhicule.`));
  pendingStandalone.delete(token);
  await interaction.update(textMessage(`${EMOJI.ATTENTE} Envoi de la PDS en cours…`));
  return postStandalonePds(interaction, { ...pending, vehicle: `${pending.plate} - ${name.replace(/`/g, "'")}` });
}

module.exports = {
  handlePdsEditButton,
  handlePdsEditModal,
  handlePdsDeleteButton,
  handlePdsDeleteCancel,
  handleStandalonePdsModal,
  handleStandaloneVehicleButton,
  handleStandaloneVehicleModal,
};
