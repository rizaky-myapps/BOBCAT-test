const { MessageFlags } = require('discord.js');
const AtmSession = require('../models/AtmSession');
const { config } = require('../config');
const PdsAtm = require('../models/PdsAtm');
const {
  CANCEL_OTHER,
  CANCEL_REASONS,
  CLOSED_STATUSES,
  MAX_MALLETTES,
  MIN_DISPATCH,
  RADIOS,
  START_EARLY_WINDOW,
  TENUES,
  VEHICLE_OTHER,
} = require('../atm/constants');
const { cancelSession, finishSession, startSession } = require('../atm/lifecycle');
const { FIELDS, getUploadedFiles, truncate } = require('../atm/modals');
const { renderConfirm, renderSessionPanel } = require('../atm/panel');
const { createPds } = require('../atm/pds');
const {
  buildCancelModal,
  buildDispatchModal,
  buildDriverModal,
  buildPdsModal,
  AGENT_FIELDS,
  buildAgentModal,
  getPickedAgents,
  buildSessionInfoModal,
} = require('../atm/sessionModals');
const {
  agentLabel,
  buildDispatch,
  canManageSession,
  findConflictingSessions,
  findSession,
  getAgentSlots,
  getDispatchedAgents,
  getEmployeeIds,
  getAtmVehicles,
  getAvailableChoices,
  getMinAgents,
  getPlateError,
  getUsedResources,
  hasRole,
  isBiker,
  isKnownPlate,
  isVehicleUsed,
  memberName,
  resolveVehicle,
  sessionUrl,
  syncSessionMessage,
  unknownPlateMessage,
} = require('../atm/service');
const { notifyDispatchedAgents } = require('../atm/reminders');
const { renderStartCheck } = require('../atm/startCheck');
const { isCloudinaryEnabled } = require('../services/cloudinary');
const { toUnix } = require('../utils/date');
const { ephemeralText, textMessage } = require('../utils/v2');
const { logAction, who } = require('../utils/logger');
const EMOJI = require('../emoji');

const AFTER = { returnDocument: 'after' };
const isIn = (list, value) => list.some((item) => item.value === value);

const STATUS_ERRORS = {
  pending: `${EMOJI.ERREUR} Cette action n'est possible que pour une session en attente (pas encore commencée).`,
  in_progress: `${EMOJI.ERREUR} Aucune session en cours : cette action est impossible.`,
};

/**
 * Charge la session et vérifie que l'utilisateur peut la gérer (CO-ATM ou direction)
 * et qu'elle a le statut attendu. Répond à l'utilisateur et renvoie null sinon.
 */
async function loadManageable(interaction, id, status) {
  const session = await findSession(id);
  let error = null;
  if (!session) error = `${EMOJI.ERREUR} Cette session est introuvable.`;
  else if (!canManageSession(interaction, session)) error = `${EMOJI.INTERDIT} Seuls le CO-ATM de la session et la direction peuvent la gérer.`;
  else if (status && session.status !== status) error = STATUS_ERRORS[status];

  if (!error) return session;
  if (interaction.deferred || interaction.replied) await interaction.followUp(ephemeralText(error));
  else await interaction.reply(ephemeralText(error));
  return null;
}


/* ------------------------------------------------------------------ */
/* Annuler (panneau ⚙️ ou question du salon CO-ATM)                    */
/* ------------------------------------------------------------------ */

async function handleCancelButton(interaction, [id, source = 'panel']) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  // Double vérification : dans le panneau, ou en message privé depuis la question du salon CO-ATM.
  const confirm = renderConfirm(session, 'cancel', source);
  if (source === 'panel') return interaction.update(confirm);
  return interaction.reply({ ...confirm, flags: confirm.flags | MessageFlags.Ephemeral });
}

/** « Oui, annuler la session » : ouvre le modal de la raison. */
async function handleCancelConfirm(interaction, [id, source = 'panel']) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  return interaction.showModal(buildCancelModal(session, source));
}

/** « Retour » : abandonne l'annulation ou la fin de session. */
async function handleBack(interaction, [id, source = 'panel']) {
  if (source !== 'panel') return interaction.update(textMessage(`${EMOJI.RETOUR} Annulation abandonnée.`));
  const session = await loadManageable(interaction, id);
  if (!session) return;
  if (CLOSED_STATUSES.includes(session.status)) return interaction.update(textMessage(`${EMOJI.VERROUILLE} Cette session est clôturée.`));
  return interaction.update(await renderSessionPanel(session));
}

async function handleCancelModal(interaction, [id]) {
  const [reason] = interaction.fields.getStringSelectValues(FIELDS.cancelReason);
  const details = interaction.fields.getTextInputValue(FIELDS.cancelDetails).trim() || null;
  if (!isIn(CANCEL_REASONS, reason)) return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Raison invalide.`));
  if (reason === CANCEL_OTHER && !details) {
    return interaction.reply(
      ephemeralText(`${EMOJI.ERREUR} Tu as choisi « Autre » : précise la raison dans le champ prévu. La session n’a pas été annulée.`),
    );
  }

  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;

  await interaction.deferUpdate();
  const cancelled = await cancelSession(interaction.client, session._id, {
    reason,
    details: reason === CANCEL_OTHER ? details : null,
    by: interaction.user.id,
  });
  if (!cancelled) return interaction.followUp(ephemeralText(STATUS_ERRORS.pending));
  // Le message de confirmation (panneau ou message privé) est remplacé.
  return interaction.editReply(textMessage(`${EMOJI.SESSION_ANNULEE} Session annulée.`));
}

/** Bouton « Maintenu » de la question du salon CO-ATM. */
async function handleKeepButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;

  const updated = await AtmSession.findOneAndUpdate(
    { _id: session._id, status: 'pending', 'startCheck.status': 'asked' },
    { $set: { 'startCheck.status': 'maintained', 'startCheck.maintainedAt': new Date(), 'startCheck.maintainedBy': interaction.user.id } },
    AFTER,
  );
  if (!updated) return interaction.reply(ephemeralText(`${EMOJI.INFO} Cette question n'est plus d'actualité.`));
  logAction('Session', `Session ${session._id} maintenue par ${who(interaction)}`);
  return interaction.update(renderStartCheck(updated));
}

/* ------------------------------------------------------------------ */
/* Dispatching (2 modals : agents, puis conducteur / motard)           */
/* ------------------------------------------------------------------ */

async function handleDispatchButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;

  // Dispatching déjà fait : les agents se gèrent avec Remplacer / Retirer / Ajouter un agent.
  if (session.dispatchedAt) {
    return interaction.update(
      await renderSessionPanel(
        session,
        `${EMOJI.INFO} Le dispatching est déjà fait : utilise « Remplacer un agent », « Retirer un agent » ou « Ajouter un agent ».`,
      ),
    );
  }

  const voters = getCandidates(session).slice(0, 25);
  if (!voters.length) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Aucun agent n'a voté « Je suis disponible » sur cette session.`));
  }
  const options = voters.map((userId) => ({ label: agentLabel(interaction.guild, userId), value: userId, default: false }));
  return interaction.showModal(buildDispatchModal(session, options, getAgentSlots(session)));
}

/** Agents pouvant être ajoutés au dispatch : ont voté et ne sont pas sur le dispatch. */
function getCandidates(session) {
  const excluded = new Set([session.creatorId, session.supervisorId, ...session.dispatch.map((agent) => agent.userId)]);
  return session.available.filter((userId) => !excluded.has(userId));
}

/** Vérifie le nombre d'agents et la règle de l'U2R (l'agent en plus du véhicule part en moto). */
function checkAgentGroup(guild, session, group, { allowEmpty = false } = {}) {
  const { vehicleSeats, maxAgents } = getAgentSlots(session);
  if ((!group.length && !allowEmpty) || group.length > maxAgents) return `${EMOJI.ERREUR} Sélectionne entre 1 et ${maxAgents} agents.`;
  if (group.length > vehicleSeats && !group.some((userId) => isBiker(guild.members.cache.get(userId)))) {
    return `${EMOJI.ERREUR} Le ${maxAgents}e agent part en U2R : au moins un des agents doit être U2R.`;
  }
  return null;
}

/** Passe à l'étape du conducteur, ou termine directement le dispatching s'il n'y a plus d'agent. */
async function continueWithGroup(interaction, session, group, intro) {
  if (!group.length) return finalizeDispatch(interaction, session, []);
  const updated = await AtmSession.findByIdAndUpdate(session._id, { $set: { pendingDispatch: group } }, AFTER);
  return interaction.update(
    await renderSessionPanel(
      updated,
      `${intro}${EMOJI.AGENTS} Agents : ${group.map((userId) => `<@${userId}>`).join(', ')}.\nClique sur « Choisir le conducteur » pour terminer le dispatching.`,
    ),
  );
}

/**
 * Enregistre le premier dispatching (à partir des votes). Les agents dispatchés sont prévenus dans le salon
 * RECHERCHE ATM, sauf sur une session dispatchée à la main avant d'être postée.
 */
async function finalizeDispatch(interaction, session, agents) {
  const dispatch = buildDispatch(interaction.guild, session.creatorId, session.supervisorId, agents);
  const update = { $set: { dispatch, dispatchedAt: session.dispatchedAt ?? new Date(), pendingDispatch: [], pendingReplacement: null } };

  const updated = await AtmSession.findOneAndUpdate({ _id: session._id, status: 'pending' }, update, AFTER);
  if (!updated) return interaction.update(await renderSessionPanel(session, STATUS_ERRORS.pending));
  logAction('Session', `Dispatch de la session ${session._id} fait par ${who(interaction)} : ${dispatch.map((agent) => agent.userId).join(', ')}`);
  await syncSessionMessage(interaction.client, updated);

  const notice = [`${EMOJI.SUCCES} Dispatch fait. Le bouton « Je suis disponible » est désormais inutilisable.`];
  await notifyNewAgents(interaction, updated, agents.map((agent) => agent.userId), notice);
  return interaction.update(await renderSessionPanel(updated, notice.join('\n')));
}

/** Ping des nouveaux agents dans le salon RECHERCHE ATM (pas sur une session dispatchée à la main). */
async function notifyNewAgents(interaction, session, userIds, notice) {
  if (session.manualDispatch || !userIds.length) return;
  const sent = await notifyDispatchedAgents(interaction.client, session, userIds);
  if (sent) notice.push(`${EMOJI.ENVOI} ${userIds.map((userId) => `<@${userId}>`).join(', ')} prévenu(s) dans <#${sent.channelId}>.`);
}

async function handleDispatchModal(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;

  const candidates = getCandidates(session);
  const selected = interaction.fields.getStringSelectValues(FIELDS.agents).filter((userId) => candidates.includes(userId));
  const error = checkAgentGroup(interaction.guild, session, selected);
  if (error) return interaction.update(await renderSessionPanel(session, error));
  return continueWithGroup(interaction, session, selected, '');
}

/** Agents en attente de dispatching qui doivent être en moto (au-delà des places du véhicule). */
function needsBiker(session) {
  return session.pendingDispatch.length > getAgentSlots(session).vehicleSeats;
}

async function handleDriverButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  if (!session.pendingDispatch.length) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Sélectionne d’abord les agents avec « Dispatching ».`));
  }

  const toOption = (userId) => ({ label: memberName(interaction.guild, userId), value: userId });
  const bikers = needsBiker(session)
    ? session.pendingDispatch.filter((userId) => isBiker(interaction.guild.members.cache.get(userId))).map(toOption)
    : null;
  return interaction.showModal(buildDriverModal(session, session.pendingDispatch.map(toOption), bikers));
}

async function handleDriverModal(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;

  const pending = session.pendingDispatch;
  const [driverId] = interaction.fields.getStringSelectValues(FIELDS.driver);
  const motoId = interaction.fields.fields.has(FIELDS.moto)
    ? interaction.fields.getStringSelectValues(FIELDS.moto)[0]
    : null;

  let error = null;
  if (!pending.length || !pending.includes(driverId)) error = `${EMOJI.ERREUR} Dispatching expiré : recommence avec « Dispatching ».`;
  else if (needsBiker(session)) {
    if (!motoId || !pending.includes(motoId) || !isBiker(interaction.guild.members.cache.get(motoId))) {
      error = `${EMOJI.ERREUR} Sélectionne un U2R.`;
    } else if (motoId === driverId) error = `${EMOJI.ERREUR} Le conducteur ne peut pas être l'U2R.`;
  }
  if (error) return interaction.update(await renderSessionPanel(session, error));

  // L'U2R est placé en dernier.
  const agents = [...pending.filter((userId) => userId !== motoId), ...(motoId ? [motoId] : [])].map((userId) => ({
    userId,
    driver: userId === driverId,
    moto: userId === motoId,
  }));
  return finalizeDispatch(interaction, session, agents);
}

/* ------------------------------------------------------------------ */
/* Agents après le dispatching : Remplacer / Retirer / Ajouter, Conducteur / U2R */
/* ------------------------------------------------------------------ */

/** Agents du dispatch (hors CO-ATM et superviseur) avec leur rôle. */
const currentAgents = (session) =>
  getDispatchedAgents(session).map((agent) => ({
    userId: agent.userId,
    driver: agent.roles.includes('conducteur'),
    moto: agent.roles.includes('moto'),
  }));

/** Personnes pouvant rejoindre le dispatch : celles qui ont voté, puis les autres employés (pas les bots). */
function getPickCandidates(guild, session) {
  const excluded = [session.creatorId, session.supervisorId, ...session.dispatch.map((agent) => agent.userId)].filter(Boolean);
  const voters = session.available.filter((userId) => !excluded.includes(userId));
  return { voters, employees: getEmployeeIds(guild, [...excluded, ...voters]) };
}

const toOptions = (guild, userIds) => userIds.map((userId) => ({ label: agentLabel(guild, userId), value: userId }));

/**
 * Vérifie la personne choisie pour rejoindre le dispatch (une seule, parmi les votes ou les employés,
 * pas sur une autre session au même moment). Renvoie son identifiant, ou le message d'erreur.
 */
async function checkPickedAgent(interaction, session) {
  const picked = getPickedAgents(interaction);
  if (picked.length !== 1) return { error: `${EMOJI.ERREUR} Choisis une seule personne, parmi les votes ou parmi les employés.` };
  const [userId] = picked;
  const { voters, employees } = getPickCandidates(interaction.guild, session);
  if (!voters.includes(userId) && !employees.includes(userId)) return { error: `${EMOJI.ERREUR} <@${userId}> ne peut pas être ajouté au dispatch.` };
  const [conflict] = await findConflictingSessions(session.guildId, userId, session.scheduledAt, session._id);
  if (conflict) return { error: `${EMOJI.ERREUR} <@${userId}> est déjà sur une session à ce moment-là : ${sessionUrl(conflict)}` };
  return { userId };
}

/**
 * Enregistre les agents du dispatch (l'U2R en dernier), met à jour le message de la session et le panneau.
 * `removed` : agents retirés (raison conservée, retirés aussi des disponibles) ; `added` : agents prévenus.
 */
async function saveAgents(interaction, session, agents, { removed = [], added = [], notice = [] }) {
  const ordered = [...agents.filter((agent) => !agent.moto), ...agents.filter((agent) => agent.moto)];
  const set = { dispatch: buildDispatch(interaction.guild, session.creatorId, session.supervisorId, ordered) };
  if (removed.length) {
    const removedIds = removed.map((agent) => agent.userId);
    set.available = session.available.filter((userId) => !removedIds.includes(userId));
    set.replacements = [
      ...session.replacements.map((entry) => entry.toObject?.() ?? entry),
      ...removed.map((agent) => ({ userId: agent.userId, reason: agent.reason, by: interaction.user.id, at: new Date() })),
    ];
  }
  const updated = await AtmSession.findOneAndUpdate({ _id: session._id, status: 'pending' }, { $set: set }, AFTER);
  if (!updated) return interaction.update(await renderSessionPanel(session, STATUS_ERRORS.pending));
  logAction('Session', `Agents de la session ${session._id} modifiés par ${who(interaction)} : ${notice[0] ?? ''}`.replace(/<@(\d+)>/g, '$1'));
  await syncSessionMessage(interaction.client, updated);

  const lines = [...notice];
  if (!ordered.some((agent) => agent.driver) && ordered.length) lines.push(`${EMOJI.INFO} Choisis un conducteur avec « Conducteur / U2R ».`);
  await notifyNewAgents(interaction, updated, added, lines);
  return interaction.update(await renderSessionPanel(updated, lines.join('\n')));
}

/** Agents nécessaires pour ouvrir un des modals d'agent (sinon le panneau l'indique). */
async function requireAgents(interaction, session) {
  if (currentAgents(session).length) return true;
  await interaction.update(await renderSessionPanel(session, `${EMOJI.ERREUR} Aucun agent sur le dispatch.`));
  return false;
}

/** Remplacer un agent : l'agent, la raison, puis le remplaçant (parmi les votes ou les employés). */
async function handleReplaceAgentButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session || !(await requireAgents(interaction, session))) return;
  const { voters, employees } = getPickCandidates(interaction.guild, session);
  if (!voters.length && !employees.length) {
    return interaction.update(await renderSessionPanel(session, `${EMOJI.ERREUR} Personne d'autre ne peut rejoindre le dispatch (ni vote, ni employé disponible).`));
  }
  return interaction.showModal(
    buildAgentModal({
      customId: `atm:preplsub:${id}`,
      title: 'Remplacer un agent',
      agentsLabel: 'Agent à remplacer',
      agents: toOptions(interaction.guild, currentAgents(session).map((agent) => agent.userId)),
      reason: true,
      pickLabel: 'Remplaçant',
      voters: toOptions(interaction.guild, voters),
      employees: toOptions(interaction.guild, employees),
    }),
  );
}

async function handleReplaceAgentModal(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  const agents = currentAgents(session);
  const [oldId] = interaction.fields.getStringSelectValues(AGENT_FIELDS.agent);
  const reason = interaction.fields.getTextInputValue(AGENT_FIELDS.reason).trim();
  const old = agents.find((agent) => agent.userId === oldId);

  let error = null;
  let userId = null;
  if (!old) error = `${EMOJI.ERREUR} Cet agent n'est plus sur le dispatch.`;
  else if (!reason) error = `${EMOJI.ERREUR} Indique la raison du remplacement.`;
  else ({ userId, error } = await checkPickedAgent(interaction, session));
  if (!error && old.moto && !isBiker(interaction.guild.members.cache.get(userId))) {
    error = `${EMOJI.ERREUR} <@${oldId}> est l'U2R : son remplaçant doit être U2R. Sinon, change d'abord l'U2R avec « Conducteur / U2R ».`;
  }
  if (error) return interaction.update(await renderSessionPanel(session, `${error}\nAucune modification enregistrée.`));

  const next = agents.map((agent) => (agent.userId === oldId ? { ...agent, userId } : agent));
  return saveAgents(interaction, session, next, {
    removed: [{ userId: oldId, reason }],
    added: [userId],
    notice: [`${EMOJI.REMPLACEMENT} <@${oldId}> remplacé par <@${userId}> : ${reason}`],
  });
}

/** Retirer un agent (sans remplaçant), avec la raison. */
async function handleRemoveAgentButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session || !(await requireAgents(interaction, session))) return;
  return interaction.showModal(
    buildAgentModal({
      customId: `atm:pretiresub:${id}`,
      title: 'Retirer un agent',
      agentsLabel: 'Agent à retirer',
      agents: toOptions(interaction.guild, currentAgents(session).map((agent) => agent.userId)),
      reason: true,
    }),
  );
}

async function handleRemoveAgentModal(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  const agents = currentAgents(session);
  const [oldId] = interaction.fields.getStringSelectValues(AGENT_FIELDS.agent);
  const reason = interaction.fields.getTextInputValue(AGENT_FIELDS.reason).trim();
  let error = null;
  if (!agents.some((agent) => agent.userId === oldId)) error = `${EMOJI.ERREUR} Cet agent n'est plus sur le dispatch.`;
  else if (!reason) error = `${EMOJI.ERREUR} Indique la raison du retrait.`;
  if (error) return interaction.update(await renderSessionPanel(session, `${error}\nAucune modification enregistrée.`));

  return saveAgents(interaction, session, agents.filter((agent) => agent.userId !== oldId), {
    removed: [{ userId: oldId, reason }],
    notice: [`${EMOJI.REMPLACEMENT} <@${oldId}> retiré de la session : ${reason}`],
  });
}

/** Ajouter un agent (s'il reste de la place), parmi les votes ou les employés. */
async function handleAddAgentButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  if (currentAgents(session).length >= getAgentSlots(session).maxAgents) {
    return interaction.update(await renderSessionPanel(session, `${EMOJI.ERREUR} Le dispatch est complet.`));
  }
  const { voters, employees } = getPickCandidates(interaction.guild, session);
  if (!voters.length && !employees.length) {
    return interaction.update(await renderSessionPanel(session, `${EMOJI.ERREUR} Personne d'autre ne peut rejoindre le dispatch (ni vote, ni employé disponible).`));
  }
  return interaction.showModal(
    buildAgentModal({
      customId: `atm:paddsub:${id}`,
      title: 'Ajouter un agent',
      voters: toOptions(interaction.guild, voters),
      employees: toOptions(interaction.guild, employees),
    }),
  );
}

async function handleAddAgentModal(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  const agents = currentAgents(session);
  const { vehicleSeats, maxAgents } = getAgentSlots(session);

  let { userId, error } = agents.length >= maxAgents ? { error: `${EMOJI.ERREUR} Le dispatch est complet.` } : await checkPickedAgent(interaction, session);
  const added = { userId, driver: false, moto: false };
  const next = [...agents, added];
  const notice = [`${EMOJI.SUCCES} <@${userId}> ajouté au dispatch.`];
  // Au-delà des places du véhicule, un agent part en U2R.
  if (!error && next.length > vehicleSeats && !agents.some((agent) => agent.moto)) {
    // L'agent ajouté s'il est U2R, sinon un autre agent U2R (pas le conducteur) ; modifiable avec « Conducteur / U2R ».
    const biker = [added, ...agents].find((agent) => !agent.driver && isBiker(interaction.guild.members.cache.get(agent.userId)));
    if (biker) {
      biker.moto = true;
      notice.push(`${EMOJI.U2R} <@${biker.userId}> part en U2R (modifiable avec « Conducteur / U2R »).`);
    } else error = `${EMOJI.ERREUR} Le ${maxAgents}e agent part en U2R : au moins un des agents (autre que le conducteur) doit être U2R.`;
  }
  if (error) return interaction.update(await renderSessionPanel(session, `${error}\nAucune modification enregistrée.`));
  return saveAgents(interaction, session, next, { added: [userId], notice });
}

/** Changer le conducteur et l'U2R sans refaire le dispatch. */
async function handleRolesButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session || !(await requireAgents(interaction, session))) return;
  const agents = currentAgents(session);
  const toOption = (userId) => ({ label: memberName(interaction.guild, userId), value: userId });
  const needsMoto = agents.length > getAgentSlots(session).vehicleSeats;
  const bikers = needsMoto ? agents.filter((agent) => isBiker(interaction.guild.members.cache.get(agent.userId))).map((agent) => toOption(agent.userId)) : null;
  if (needsMoto && !bikers.length) {
    return interaction.update(await renderSessionPanel(session, `${EMOJI.ERREUR} Un agent doit partir en U2R, mais aucun agent du dispatch n'est U2R.`));
  }
  return interaction.showModal(
    buildDriverModal(session, agents.map((agent) => toOption(agent.userId)), bikers, `atm:prolessub:${id}`, {
      driverId: agents.find((agent) => agent.driver)?.userId,
      motoId: agents.find((agent) => agent.moto)?.userId,
    }),
  );
}

async function handleRolesModal(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  const agents = currentAgents(session);
  const ids = agents.map((agent) => agent.userId);
  const [driverId] = interaction.fields.getStringSelectValues(FIELDS.driver);
  const motoId = interaction.fields.fields.has(FIELDS.moto) ? interaction.fields.getStringSelectValues(FIELDS.moto)[0] : null;
  const needsMoto = agents.length > getAgentSlots(session).vehicleSeats;

  let error = null;
  if (!ids.includes(driverId)) error = `${EMOJI.ERREUR} Cet agent n'est plus sur le dispatch.`;
  else if (needsMoto) {
    if (!motoId || !ids.includes(motoId) || !isBiker(interaction.guild.members.cache.get(motoId))) error = `${EMOJI.ERREUR} Sélectionne un U2R.`;
    else if (motoId === driverId) error = `${EMOJI.ERREUR} Le conducteur ne peut pas être l'U2R.`;
  }
  if (error) return interaction.update(await renderSessionPanel(session, `${error}\nAucune modification enregistrée.`));

  const next = agents.map((agent) => ({ ...agent, driver: agent.userId === driverId, moto: needsMoto && agent.userId === motoId }));
  return saveAgents(interaction, session, next, {
    notice: [`${EMOJI.SUCCES} Conducteur : <@${driverId}>${needsMoto ? ` • U2R : <@${motoId}>` : ''}.`],
  });
}

/* ------------------------------------------------------------------ */
/* Voir les PDS de la session (pendant la session)                     */
/* ------------------------------------------------------------------ */

async function handlePdsListButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'in_progress');
  if (!session) return;
  const list = (await PdsAtm.find({ sessionId: session._id })).sort((a, b) => a.number - b.number);
  const lines = list.map((pds) => {
    const url = `https://discord.com/channels/${pds.guildId}/${pds.channelId}/${pds.messageId}`;
    const time = pds.createdAt ? ` • <t:${toUnix(pds.createdAt)}:t>` : '';
    return `> - **PDS n°${String(pds.number).padStart(2, '0')}** • ${pds.mallettes} mallette${pds.mallettes > 1 ? 's' : ''}${time} : ${url}`;
  });
  return interaction.reply(
    ephemeralText([`### PDS de la session (${list.length})`, lines.length ? lines.join('\n') : 'Aucune PDS sur cette session pour le moment.'].join('\n')),
  );
}

/* ------------------------------------------------------------------ */
/* Informations (radio, véhicule, tenue)                               */
/* ------------------------------------------------------------------ */

async function handleInfoButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  // Les radios et véhicules utilisés par une autre session à la même heure ne sont pas proposés.
  const choices = await getAvailableChoices(session.guildId, await getUsedResources(session.guildId, session.scheduledAt, session._id));
  if (!choices.radios.length) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Toutes les radios sont déjà utilisées par une autre session à ce moment-là.`));
  }
  return interaction.showModal(buildSessionInfoModal(session, choices));
}

async function handleInfoModal(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;

  const { fields } = interaction;
  const [radio] = fields.getStringSelectValues(FIELDS.radio);
  const [tenue] = fields.getStringSelectValues(FIELDS.tenue);
  const [vehicleChoice] = fields.getStringSelectValues(FIELDS.vehicle);
  const rawPlate = fields.getTextInputValue(FIELDS.vehicleOther);
  const vehicle = resolveVehicle(vehicleChoice, rawPlate);

  const used = await getUsedResources(session.guildId, session.scheduledAt, session._id);
  const choices = await getAvailableChoices(session.guildId, used);
  const isOther = vehicleChoice === VEHICLE_OTHER;
  const atmVehicles = await getAtmVehicles(session.guildId);

  let error = null;
  if (!isIn(RADIOS, radio) || !isIn(TENUES, tenue) || (!isOther && !isIn(atmVehicles, vehicleChoice))) {
    error = `${EMOJI.ERREUR} Réponses invalides.`;
  } else if (isOther && getPlateError(rawPlate)) error = getPlateError(rawPlate);
  // « Autre » : la plaque doit être celle d'un véhicule de la base (/gestion → Véhicules).
  else if (isOther && !(await isKnownPlate(session.guildId, rawPlate))) error = unknownPlateMessage(rawPlate);
  else if (!isIn(choices.radios, radio) || !isIn(choices.vehicles, vehicleChoice)) {
    error = `${EMOJI.ERREUR} Cette radio ou ce véhicule est déjà utilisé par une autre session à ce moment-là.`;
  } else if (isVehicleUsed(used, vehicle)) {
    // « Autre » : la plaque saisie ne doit pas être celle d'un véhicule déjà utilisé à ce moment-là.
    error = `${EMOJI.ERREUR} La plaque \`${vehicle}\` est déjà utilisée par une autre session à ce moment-là : choisis-en une autre.`;
  }
  if (error) return interaction.update(await renderSessionPanel(session, `${error} Aucune modification enregistrée.`));

  const updated = await AtmSession.findByIdAndUpdate(session._id, { $set: { radio, tenue, vehicle } }, AFTER);
  logAction('Session', `Informations de la session ${session._id} modifiées par ${who(interaction)} : radio ${radio}, tenue ${tenue}, véhicule ${vehicle}`);
  await syncSessionMessage(interaction.client, updated);
  return interaction.update(await renderSessionPanel(updated, `${EMOJI.SUCCES} Informations de la session mises à jour.`));
}

/* ------------------------------------------------------------------ */
/* Commencer / Finir la session                                        */
/* ------------------------------------------------------------------ */

async function handleStartButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  const error = startError(session);
  if (error) return interaction.update(await renderSessionPanel(session, error));
  // Double vérification : tous les agents du dispatch doivent être autour de la table.
  return interaction.update(renderConfirm(session, 'start'));
}

/**
 * Une session peut commencer jusqu'à 10 minutes avant son heure prévue (même si c'est la veille, ex : 23:58
 * pour une session à 00:05) ou après, avec un nombre minimum de personnes sur le dispatch.
 */
function startError(session) {
  const now = Date.now();
  const start = session.scheduledAt.getTime();
  if (now < start) {
    const ts = toUnix(session.scheduledAt);
    if (now < start - START_EARLY_WINDOW) {
      const earliest = toUnix(new Date(start - START_EARLY_WINDOW));
      return `${EMOJI.ERREUR} La session est prévue le <t:${ts}:d> à <t:${ts}:t> : elle peut commencer au plus tôt 10 minutes avant, à partir du <t:${earliest}:d> à <t:${earliest}:t> (<t:${earliest}:R>).`;
    }
  }
  if (session.dispatch.length >= MIN_DISPATCH) return null;
  return `${EMOJI.ERREUR} Il faut au moins ${MIN_DISPATCH} personnes sur le dispatch pour commencer (CO-ATM${session.supervisorId ? ' et superviseur' : ''} compris) : dispatche au moins ${getMinAgents(session)} agent(s).`;
}

/** « Oui, ils sont tous là » : la session commence. */
async function handleStartConfirm(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'pending');
  if (!session) return;
  const error = startError(session);
  if (error) return interaction.update(await renderSessionPanel(session, error));

  const started = await startSession(interaction.client, session._id);
  if (!started) return interaction.update(await renderSessionPanel(session, STATUS_ERRORS.pending));
  return interaction.update(await renderSessionPanel(started, `${EMOJI.SESSION_COMMENCEE} Session commencée.`));
}

async function handleFinishButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'in_progress');
  if (!session) return;
  return interaction.update(renderConfirm(session, 'finish')); // double vérification
}

/** « Oui, terminer la session ». */
async function handleFinishConfirm(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'in_progress');
  if (!session) return;

  await interaction.deferUpdate();
  const finished = await finishSession(interaction.client, session._id);
  if (!finished) return interaction.followUp(ephemeralText(STATUS_ERRORS.in_progress));
  return interaction.editReply(textMessage(`${EMOJI.SESSION_TERMINEE} Session terminée.`));
}

/* ------------------------------------------------------------------ */
/* Nouvelle PDS                                                        */
/* ------------------------------------------------------------------ */

async function handlePdsButton(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'in_progress');
  if (!session) return;
  if (!isCloudinaryEnabled()) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Cloudinary n'est pas configuré : impossible d'enregistrer la photo.`));
  }
  return interaction.showModal(buildPdsModal(session));
}

async function handlePdsModal(interaction, [id]) {
  const session = await loadManageable(interaction, id, 'in_progress');
  if (!session) return;

  const mallettes = Number(interaction.fields.getStringSelectValues(FIELDS.mallettes)[0]);
  const [attachment] = getUploadedFiles(interaction, FIELDS.photo);
  if (!Number.isInteger(mallettes) || mallettes < 1 || mallettes > MAX_MALLETTES) {
    return interaction.update(await renderSessionPanel(session, `${EMOJI.ERREUR} Nombre de mallettes invalide.`));
  }
  if (!attachment?.contentType?.startsWith('image/')) {
    return interaction.update(await renderSessionPanel(session, `${EMOJI.ERREUR} Ajoute une photo (image) de l'emplacement de l'ATM.`));
  }

  // L'envoi de la photo sur Cloudinary peut dépasser les 3 secondes accordées par Discord.
  await interaction.deferUpdate();
  try {
    const { message } = await createPds(interaction, session, { mallettes, attachment });
    // Numéro de l'ATM sur la session (le numéro du jour reste affiché sur la PDS elle-même).
    const onSession = await PdsAtm.countDocuments({ sessionId: session._id });
    return interaction.editReply(
      await renderSessionPanel(session, `PDS n°${String(onSession).padStart(2, '0')} posté : ${message.url}`),
    );
  } catch (error) {
    console.error('[PDS] Création impossible :', error);
    return interaction.editReply(await renderSessionPanel(session, `${EMOJI.ERREUR} Impossible d'envoyer la PDS : ${error.message}`));
  }
}

module.exports = {
  handleCancelButton,
  handleCancelConfirm,
  handleCancelModal,
  handleBack,
  handleKeepButton,
  handleDispatchButton,
  handleDispatchModal,
  handleReplaceAgentButton,
  handleReplaceAgentModal,
  handleRemoveAgentButton,
  handleRemoveAgentModal,
  handleAddAgentButton,
  handleAddAgentModal,
  handleRolesButton,
  handleRolesModal,
  handlePdsListButton,
  handleDriverButton,
  handleDriverModal,
  handleInfoButton,
  handleInfoModal,
  handleStartButton,
  handleStartConfirm,
  handleFinishButton,
  handleFinishConfirm,
  handlePdsButton,
  handlePdsModal,
};
