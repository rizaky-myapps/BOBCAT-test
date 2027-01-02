const { ButtonBuilder, ButtonStyle } = require('discord.js');
const { isValidObjectId } = require('mongoose');
const AtmSession = require('../models/AtmSession');
const AtmSessionBasket = require('../models/AtmSessionBasket');
const Vehicle = require('../models/Vehicle');
const { tagIdsForMission } = require('../gestion/vehicleTags');
const { config } = require('../config');
const { renderSessionMessage } = require('./message');
const {
  MAX_PLATE_LENGTH,
  MANUAL_FULL_AGENTS,
  MIN_DISPATCH,
  RADIOS,
  SESSION_DURATION,
  VEHICLE_CAPACITY,
  VEHICLE_OTHER,
  VEHICLE_OTHER_CHOICE,
  roleEmojis,
} = require('./constants');
const { isNewcomer } = require('./experience');
const { dayKey, formatDateTime, getDayBounds } = require('../utils/date');
const { logAction } = require('../utils/logger');
const EMOJI = require('../emoji');

/** Libellé du véhicule à partir de la valeur du menu (ou de la plaque saisie pour « Autre »). */
function resolveVehicle(value, plate) {
  if (value === VEHICLE_OTHER) return normalizeVehicle(plate) || null;
  return value || null;
}

/**
 * Vérifie la plaque saisie pour le véhicule « Autre » : 8 caractères maximum, uniquement des lettres,
 * des chiffres et des espaces, et pas uniquement des espaces.
 * @returns {string|null} Le message d'erreur, ou null si la plaque est valide.
 */
function getPlateError(plate) {
  const value = String(plate ?? '');
  if (!value.trim()) {
    return `${EMOJI.ERREUR} Tu as choisi « Autre » : renseigne la plaque du véhicule (elle ne peut pas contenir que des espaces).`;
  }
  if (value.length > MAX_PLATE_LENGTH || !/^[A-Za-z0-9 ]+$/.test(value)) {
    return `${EMOJI.ERREUR} La plaque doit faire ${MAX_PLATE_LENGTH} caractères maximum : lettres, chiffres et espaces uniquement.`;
  }
  return null;
}

/** Mention utilisée quand le ping des agents est activé : rôle employés du .env, sinon @everyone. */
function getPingMention() {
  return config.roles.employees ? `<@&${config.roles.employees}>` : '@everyone';
}

/** Le membre a-t-il ce rôle ? (GuildMember ou membre brut de l'API) */
function hasRole(member, roleId) {
  if (!roleId || !member) return false;
  return Array.isArray(member.roles) ? member.roles.includes(roleId) : Boolean(member.roles?.cache?.has(roleId));
}

/** Le membre a-t-il le rôle CO ATM ? (il n'a alors pas besoin d'être supervisé) */
const isCoAtm = (member) => hasRole(member, config.roles.coAtm);

/** Le créateur du brouillon doit-il choisir un superviseur ? */
function needsSupervisor(guild, draft) {
  return !isCoAtm(guild.members.cache.get(draft.userId));
}

/** Superviseur ayant validé sa présence pour ce brouillon, sinon null. */
function getConfirmedSupervisorId(draft) {
  const request = draft.supervisorRequest;
  return request?.status === 'accepted' && request.supervisorId === draft.supervisorId ? draft.supervisorId : null;
}

/** Le membre a-t-il le rôle Unité 2 roues ? (seul un tel agent peut être en moto) */
const isBiker = (member) => hasRole(member, config.roles.unite2Roues);

const truncate = (value, max) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** Nom affiché d'un membre (surnom sur le serveur). */
const memberName = (guild, userId) => {
  const member = guild.members.cache.get(userId);
  return truncate(member?.nickname ?? member?.displayName ?? userId, 100);
};

/**
 * Libellé d'un agent dans les listes du dispatching : pseudo suivi de ses habilitations,
 * ex : « Yvick Waler 🏍️ 🔫 », « Yvick Waler 🆕 🏍️ », « Yvick Waler 🔫 » (🆕 jamais fait de session ATM, toujours
 * en premier ; 🏍️ U2R ; 🔫 fusil à pompe, toujours en dernier).
 * Le texte d'une liste de choix n'affiche pas les émojis du serveur : émojis normaux (EMOJI.plain).
 */
function agentLabel(guild, userId) {
  const member = guild.members.cache.get(userId);
  const roles = [...(isBiker(member) ? ['moto'] : []), ...(hasRole(member, config.roles.fusilAPompe) ? ['pompe'] : [])];
  const tags = roleEmojis(roles, { newcomer: isNewcomer(guild.id, userId), plain: true });
  const suffix = tags.length ? ` ${tags.join(' ')}` : '';
  return `${truncate(member?.nickname ?? member?.displayName ?? userId, 100 - suffix.length)}${suffix}`;
}

/** Membre pouvant être dispatché à la main : rôle employés (BOBCAT_EMPLOYEES_ROLE_ID), pas un bot. */
const isEmployee = (member) => Boolean(member) && !member.user?.bot && hasRole(member, config.roles.employees);

/** Employés pouvant être dispatchés à la main (sauf `excludedIds`), triés par pseudo. */
function getEmployeeIds(guild, excludedIds = []) {
  return [...guild.members.cache.values()]
    .filter((member) => isEmployee(member) && !excludedIds.includes(member.id))
    .sort((a, b) => a.displayName.localeCompare(b.displayName, 'fr', { numeric: true, sensitivity: 'base' }))
    .map((member) => member.id);
}

/** 3 agents ou plus choisis à la main : session complète, le ping des employés est retiré automatiquement. */
const isManualFull = (draft) => (draft.manualAgents?.length ?? 0) >= MANUAL_FULL_AGENTS;

/** Ping des employés à la publication : choix du bouton, sauf session complète à la main. */
const shouldPing = (draft) => Boolean(draft.ping) && !isManualFull(draft);

/** Superviseur prévu pour le brouillon (uniquement si le créateur n'a pas le rôle CO ATM). */
const getDraftSupervisorId = (guild, draft) => (needsSupervisor(guild, draft) ? draft.supervisorId : null);

/**
 * Agents choisis à la main dans l'aperçu, avec leur rôle (conducteur, U2R en dernier).
 * Vide tant que le conducteur n'est pas choisi : la session sera alors dispatchée à partir des votes.
 */
function getManualAgents(draft) {
  if (!draft.manualAgents?.length || !draft.manualDriverId) return [];
  const ids = [...draft.manualAgents.filter((userId) => userId !== draft.manualMotoId), ...(draft.manualMotoId ? [draft.manualMotoId] : [])];
  return ids.map((userId) => ({ userId, driver: userId === draft.manualDriverId, moto: userId === draft.manualMotoId }));
}

/**
 * Vérifie les agents choisis à la main pour une session : employés (pas de bot), ni le CO-ATM ni le
 * superviseur, pas sur une autre session au même moment, nombre d'agents et règle de l'U2R.
 * @param {{ guildId: string, creatorId: string, supervisorId: string|null, scheduledAt: Date }} session
 * @returns {Promise<string|null>} Les erreurs (une par ligne), ou null.
 */
async function checkManualAgents(guild, session, userIds) {
  const errors = [];
  for (const userId of userIds) {
    const member = guild.members.cache.get(userId);
    if (userId === session.creatorId) errors.push(`${EMOJI.ERREUR} <@${userId}> est le CO-ATM de la session et figure déjà sur le dispatch.`);
    else if (userId === session.supervisorId) errors.push(`${EMOJI.ERREUR} <@${userId}> est le superviseur de la session et figure déjà sur le dispatch.`);
    else if (!isEmployee(member)) errors.push(`${EMOJI.ERREUR} <@${userId}> n'a pas le rôle employés.`);
    else {
      const [conflict] = await findConflictingSessions(session.guildId, userId, session.scheduledAt);
      if (conflict) errors.push(`${EMOJI.ERREUR} <@${userId}> est déjà sur une session à ce moment-là : ${sessionUrl(conflict)}`);
    }
  }
  const { vehicleSeats, maxAgents } = getAgentSlots(session);
  if (userIds.length > maxAgents) errors.push(`${EMOJI.ERREUR} Sélectionne ${maxAgents} agents au maximum.`);
  else if (userIds.length > vehicleSeats && !userIds.some((userId) => isBiker(guild.members.cache.get(userId)))) {
    errors.push(`${EMOJI.ERREUR} Le ${maxAgents}e agent part en U2R : au moins un des agents doit être U2R.`);
  }
  return errors.length ? errors.join('\n') : null;
}

/**
 * Agents sur dispatch : n°1 le CO-ATM (créateur), n°2 le superviseur s'il y en a un, puis les agents
 * choisis via « Dispatching ».
 * Logos : 🛡️ CO-ATM, 🧳 superviseur, 🚙 conducteur, 🏍️ motard, 🔫 rôle Fusil à pompe.
 * @param {import('discord.js').Guild} guild
 * @param {{ userId: string, driver?: boolean, moto?: boolean }[]} [agents]
 */
function buildDispatch(guild, creatorId, supervisorId, agents = []) {
  const shotgun = (userId) => (hasRole(guild.members.cache.get(userId), config.roles.fusilAPompe) ? ['pompe'] : []);

  const dispatch = [{ userId: creatorId, roles: ['chef', ...shotgun(creatorId)] }];
  if (supervisorId && supervisorId !== creatorId) {
    dispatch.push({ userId: supervisorId, roles: ['co_atm', ...shotgun(supervisorId)] });
  }
  for (const agent of agents) {
    const roles = [...shotgun(agent.userId)];
    if (agent.driver) roles.push('conducteur');
    if (agent.moto) roles.push('moto');
    dispatch.push({ userId: agent.userId, roles });
  }
  return dispatch;
}

/**
 * Places disponibles pour les agents : le véhicule (CO-ATM et superviseur compris) + 1 en moto.
 * Sans superviseur : 3 dans le véhicule + 1 moto ; avec superviseur : 2 dans le véhicule + 1 moto.
 */
function getAgentSlots(session) {
  const leaders = session.supervisorId ? 2 : 1;
  const vehicleSeats = VEHICLE_CAPACITY - leaders;
  return { vehicleSeats, maxAgents: vehicleSeats + 1 };
}

/** Agents ajoutés via « Dispatching » (hors CO-ATM et superviseur). */
const getDispatchedAgents = (session) =>
  session.dispatch.filter((agent) => agent.userId !== session.creatorId && agent.userId !== session.supervisorId);

/**
 * Peuvent gérer la session : son CO-ATM (son créateur), son superviseur (au cas où l'agent supervisé n'y arrive
 * pas) et les membres ayant le rôle Direction.
 */
function canManageSession(interaction, session) {
  return (
    interaction.user.id === session.creatorId ||
    (Boolean(session.supervisorId) && interaction.user.id === session.supervisorId) ||
    hasRole(interaction.member, config.roles.direction)
  );
}

/**
 * Sessions (en attente ou en cours) prévues aujourd'hui que le membre dirige ou sur lesquelles il est au dispatch.
 * Les sessions terminées ou annulées ne comptent pas.
 * @returns {Promise<{ session: object, leads: boolean }[]>}
 */
async function findTodaySessionsForUser(guildId, userId, now = new Date()) {
  const { start, end } = getDayBounds(now, config.timezone);
  const sessions = await AtmSession.find({ guildId, scheduledAt: { $gte: start, $lt: end } });
  return sessions
    .filter((session) => ['pending', 'in_progress'].includes(session.status) && session.messageId)
    .filter((session) => dayKey(session.scheduledAt, config.timezone) === dayKey(now, config.timezone))
    .filter((session) => session.creatorId === userId || session.dispatch.some((agent) => agent.userId === userId))
    .map((session) => ({ session, leads: session.creatorId === userId }));
}

/** Agents à dispatcher au minimum pour pouvoir commencer (en plus du CO-ATM et du superviseur). */
const getMinAgents = (session) => Math.max(0, MIN_DISPATCH - (session.supervisorId ? 2 : 1));

/** Session qui occupe son créneau : postée et en attente / en cours (ou ancienne session programmée pas encore postée). */
const isActiveSession = (session) =>
  session.status === 'scheduled' || (['pending', 'in_progress'].includes(session.status) && Boolean(session.messageId));

/** Le membre est-il sur cette session ? (CO-ATM, dispatch ou vote « Je suis disponible ») */
const isInvolved = (session, userId) =>
  session.creatorId === userId ||
  session.dispatch.some((agent) => agent.userId === userId) ||
  session.available.includes(userId);

/**
 * Sessions (en attente ou en cours) sur lesquelles le membre est déjà, et qui chevauchent
 * une session prévue à `scheduledAt` (une session dure environ 1h30).
 */
async function findConflictingSessions(guildId, userId, scheduledAt, excludeId = null) {
  const time = scheduledAt.getTime();
  const sessions = await AtmSession.find({
    guildId,
    scheduledAt: { $gt: new Date(time - SESSION_DURATION), $lt: new Date(time + SESSION_DURATION) },
  });
  return sessions.filter(
    (session) => isActiveSession(session) && String(session._id) !== String(excludeId) && isInvolved(session, userId),
  );
}

/**
 * Vérifie la date d'une nouvelle session : pas déjà passée, et pas pendant une autre session du créateur
 * (il peut en prévoir une plus tard). Moins de 10 minutes avant : une confirmation est demandée à l'envoi.
 * @returns {Promise<string|null>} Le message d'erreur, ou null si la date convient.
 */
async function checkSessionDate(guildId, userId, scheduledAt) {
  if (scheduledAt.getTime() <= Date.now()) {
    return `${EMOJI.ERREUR} Cette heure est déjà passée : choisis une heure à venir.`;
  }
  const [conflict] = await findConflictingSessions(guildId, userId, scheduledAt);
  if (conflict) {
    return `${EMOJI.ERREUR} Tu es déjà sur une session à ce moment-là : ${sessionUrl(conflict)}
Une session dure environ 1h30 : choisis une heure qui ne la chevauche pas.`;
  }
  return null;
}

/** Plaque / nom de véhicule normalisé pour comparer (majuscules, espaces simples). */
const normalizeVehicle = (vehicle) => String(vehicle ?? '').replace(/\s+/g, ' ').trim().toUpperCase();

/**
 * Radios et véhicules déjà utilisés par une session postée (en attente ou en cours) qui chevauche
 * `scheduledAt` (une session dure environ 1h30). `excludeId` : session à ignorer (celle qu'on modifie).
 * @returns {Promise<{ radios: Set<string>, vehicles: Set<string> }>} vehicles : noms normalisés.
 */
async function getUsedResources(guildId, scheduledAt, excludeId = null) {
  const time = scheduledAt.getTime();
  const sessions = await AtmSession.find({
    guildId,
    scheduledAt: { $gt: new Date(time - SESSION_DURATION), $lt: new Date(time + SESSION_DURATION) },
  });
  const active = sessions.filter((session) => isActiveSession(session) && String(session._id) !== String(excludeId));
  return {
    radios: new Set(active.map((session) => session.radio)),
    vehicles: new Set(active.map((session) => normalizeVehicle(session.vehicle))),
  };
}

/**
 * Véhicules proposés dans /atm : ceux de la base (/gestion → Véhicules) ayant un tag dont une des missions est
 * « Session ATM » (/gestion → Tags des véhicules), triés par nom. La valeur du menu est la plaque.
 */
async function getAtmVehicles(guildId) {
  const tagIds = new Set((await tagIdsForMission(guildId, 'atm')).map(String));
  const vehicles = (await Vehicle.find({ guildId })).filter((vehicle) => (vehicle.tags ?? []).some((id) => tagIds.has(String(id))));
  return vehicles
    .sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base', numeric: true }) || a.plate.localeCompare(b.plate, 'fr', { numeric: true }))
    .map((vehicle) => ({ value: vehicle.plate, label: `${vehicle.plate} (${vehicle.name})` }));
}

/** Message affiché quand la plaque saisie pour « Autre » n'est pas celle d'un véhicule de la base. */
const unknownPlateMessage = (plate) =>
  `${EMOJI.ERREUR} La plaque \`${normalizeVehicle(plate)}\` n'est pas dans la liste des véhicules : vérifie que tu l'as bien écrite, sinon ce véhicule n'existe pas dans la base de données (/gestion → Liste des véhicules).`;

/** La plaque saisie pour « Autre » est-elle celle d'un véhicule de la base (/gestion → Véhicules) ? */
const isKnownPlate = async (guildId, plate) => Boolean(await Vehicle.findOne({ guildId, plate: normalizeVehicle(plate) }));

/** Radios et véhicules ATM encore disponibles (« Autre » reste toujours proposé ; 25 choix au maximum). */
async function getAvailableChoices(guildId, used) {
  const vehicles = (await getAtmVehicles(guildId)).filter((vehicle) => !used.vehicles.has(normalizeVehicle(vehicle.value)));
  return {
    radios: RADIOS.filter((radio) => !used.radios.has(radio.value)),
    vehicles: [...vehicles.slice(0, 24), VEHICLE_OTHER_CHOICE],
  };
}

/** Le véhicule (libellé ou plaque) est-il déjà utilisé ? */
const isVehicleUsed = (used, vehicle) => Boolean(vehicle) && used.vehicles.has(normalizeVehicle(vehicle));

/** Bouton-lien « Voir la session » vers le message d'une session. */
const sessionLinkButton = (session) =>
  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Voir la session').setURL(sessionUrl(session));

/** Salon RECHERCHE ATM (rappels et annulations pour les agents), à défaut celui de la session. */
const fetchRechercheChannel = (client, session) =>
  client.channels.fetch(config.channels.rechercheAtm ?? session.channelId);

/** Lien vers le message d'une session. */
const sessionUrl = (session) =>
  `https://discord.com/channels/${session.guildId}/${session.channelId}/${session.messageId}`;

async function fetchAtmChannel(client) {
  const channelId = config.channels.sessionAtm;
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased() || !channel.isSendable?.()) {
    throw new Error(`Le salon des sessions ATM (${channelId}) est introuvable ou inaccessible au bot.`);
  }
  return channel;
}

/**
 * Crée la session en base à partir du brouillon de l'aperçu, puis publie le message dans le salon ATM.
 * @param {import('discord.js').Interaction} interaction
 * @param {import('../models/AtmDraft')} draft
 */
/** Données d'une session à partir du brouillon de l'aperçu. */
function sessionDataFromDraft(guild, draft) {
  const supervisorId = getConfirmedSupervisorId(draft);
  // Dispatch fait à la main avant de poster : la session est postée déjà dispatchée.
  const agents = getManualAgents(draft);
  return {
    guildId: guild.id,
    channelId: config.channels.sessionAtm,
    creatorId: draft.userId,
    scheduledAt: draft.scheduledAt,
    tenue: draft.tenue,
    radio: draft.radio,
    vehicle: resolveVehicle(draft.vehicle, draft.plate),
    supervisorId,
    pingMention: shouldPing(draft) ? getPingMention() : null,
    dispatch: buildDispatch(guild, draft.userId, supervisorId, agents),
    dispatchedAt: agents.length ? new Date() : null,
    manualDispatch: agents.length > 0,
  };
}

/** Envoie le message de la session dans le salon des sessions ATM et enregistre son identifiant. */
async function postSessionMessage(client, session) {
  const channel = await fetchAtmChannel(client);
  const message = await channel.send(renderSessionMessage(session));
  session.channelId = channel.id;
  session.messageId = message.id;
  await session.save();
  return message;
}

/**
 * Crée la session en base à partir du brouillon de l'aperçu, puis publie le message dans le salon ATM.
 * @param {import('discord.js').Interaction} interaction
 * @param {import('../models/AtmDraft')} draft
 */
async function publishSession(interaction, draft) {
  await fetchAtmChannel(interaction.client); // vérifie le salon avant de créer la session
  const session = await AtmSession.create(sessionDataFromDraft(interaction.guild, draft));
  logAction('BDD', `Création dans ATM-EnCours : session ${session._id}`);
  try {
    const message = await postSessionMessage(interaction.client, session);
    logAction('Session', `Session ${session._id} publiée par ${session.creatorId} (prévue le ${formatDateTime(session.scheduledAt, config.timezone)}) : ${message.url}`);
    return { session, message };
  } catch (error) {
    await session.deleteOne().catch(() => null);
    logAction('BDD', `Suppression dans ATM-EnCours : session ${session._id} (publication impossible)`);
    throw error;
  }
}

/** Déplace une session annulée ou terminée dans la corbeille (collection ATM-Terminee). */
async function moveToBasket(session) {
  try {
    await AtmSessionBasket.create({ ...session.toObject(), movedAt: new Date() });
  } catch (error) {
    if (error.code !== 11000) throw error; // déjà dans la corbeille
  }
  await AtmSession.deleteOne({ _id: session._id });
  logAction('BDD', `Session ${session._id} (${session.status}) déplacée de ATM-EnCours vers ATM-Terminee`);
}

/** Session active, ou à défaut dans la corbeille (annulée / terminée). */
async function findSession(id) {
  if (!isValidObjectId(id)) return null;
  return (await AtmSession.findById(id)) ?? AtmSessionBasket.findById(id);
}

/** Met à jour le message public d'une session après une modification. */
async function syncSessionMessage(client, session) {
  const channel = await client.channels.fetch(session.channelId);
  await channel.messages.edit(session.messageId, renderSessionMessage(session));
}

module.exports = {
  agentLabel,
  checkManualAgents,
  getDraftSupervisorId,
  getEmployeeIds,
  getManualAgents,
  isManualFull,
  memberName,
  shouldPing,
  resolveVehicle,
  getPlateError,
  getPingMention,
  isCoAtm,
  needsSupervisor,
  getConfirmedSupervisorId,
  hasRole,
  isBiker,
  buildDispatch,
  getAgentSlots,
  getDispatchedAgents,
  getMinAgents,
  findConflictingSessions,
  checkSessionDate,
  getUsedResources,
  getAvailableChoices,
  getAtmVehicles,
  isKnownPlate,
  unknownPlateMessage,
  isVehicleUsed,
  canManageSession,
  findTodaySessionsForUser,
  sessionUrl,
  sessionLinkButton,
  fetchRechercheChannel,
  publishSession,
  postSessionMessage,
  moveToBasket,
  findSession,
  syncSessionMessage,
};
