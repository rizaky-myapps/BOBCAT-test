const { isValidObjectId } = require('mongoose');
const Vehicle = require('../models/Vehicle');
const PatrolPlace = require('../models/PatrolPlace');
const SeparatorChannel = require('../models/SeparatorChannel');
const SeparatorText = require('../models/SeparatorText');
const vehicles = require('../gestion/vehicles');
const vehicleTags = require('../gestion/vehicleTags');
const VehicleTag = require('../models/VehicleTag');
const places = require('../gestion/places');
const separators = require('../gestion/separators');
const botPresence = require('../gestion/botPresence');
const Supervisor = require('../models/Supervisor');
const supervisors = require('../gestion/supervisors');
const { config } = require('../config');
const { ephemeralPanel, getDeleteSelection, normalizeSpaces } = require('../gestion/ui');
const { ephemeralText, textMessage } = require('../utils/v2');
const { logAction, who } = require('../utils/logger');
const { PRIORITY, enqueue } = require('../utils/queue');
const { deleteTestSeparators, sendSeparators } = require('../gestion/separatorJob');
const { change, detail, inline, logChange } = require('../utils/logs');
const { formatAgentName } = require('../atm/pds');
const EMOJI = require('../emoji');

/** « un véhicule » / « 2 véhicules ». */
const count = (n, one, many) => (n > 1 ? `${n} ${many}` : one);

/** Membre dans un log : « **[13] • Kayden Wiliam** (<@id>) ». */
const memberLine = (userId, name) => `> - **${formatAgentName(name || userId)}** (<@${userId}>)`;

/** Erreur MongoDB « clé en double » (index unique). */
const isDuplicate = (error) => error?.code === 11000;

/* ------------------------------------------------------------------ */
/* Menu de /gestion : chaque partie ouvre son panneau (éphémère)       */
/* ------------------------------------------------------------------ */

const PANELS = {
  lieux: (interaction) => places.renderPlacePanel(interaction.guildId),
  sup: (interaction) => supervisors.renderSupervisorPanel(interaction.guild),
  vehicules: (interaction) => vehicles.renderVehiclePanel(interaction.guildId),
  tags: (interaction) => vehicleTags.renderTagPanel(interaction.guildId),
  sep: (interaction) => separators.renderSeparatorPanel(interaction.guild),
  bot: () => botPresence.renderBotPresencePanel(),
};

/** Choix dans le menu de gestion : la partie s'ouvre sous le menu, dans le même message (et sort de la liste). */
async function handleGestionMenu(interaction) {
  const render = PANELS[interaction.values[0]];
  if (!render) return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Choix inconnu.`));
  return interaction.update(await render(interaction));
}

/* ------------------------------------------------------------------ */
/* Véhicules                                                           */
/* ------------------------------------------------------------------ */

const updateVehiclePanel = async (interaction, options) =>
  interaction.update(await vehicles.renderVehiclePanel(interaction.guildId, options));

const handleVehiclePage = (interaction, [page]) => updateVehiclePanel(interaction, { page: Number(page) });

async function handleVehicleAddButton(interaction, [page]) {
  const names = vehicles.groupVehicles(await Vehicle.find({ guildId: interaction.guildId })).map((group) => group.name);
  return interaction.showModal(vehicles.buildAddModal(page, names, await vehicleTags.getTags(interaction.guildId)));
}

async function handleVehicleAddModal(interaction, [page]) {
  const { fields } = interaction;
  const [nameChoice] = fields.getStringSelectValues(vehicles.FIELDS.name);
  const isOther = nameChoice === vehicles.NAME_OTHER;
  const rawName = isOther ? normalizeSpaces(fields.getTextInputValue(vehicles.FIELDS.otherName)) : normalizeSpaces(nameChoice);
  const plate = vehicles.normalizePlate(fields.getTextInputValue(vehicles.FIELDS.plate));
  const km = vehicles.parseKm(fields.getTextInputValue(vehicles.FIELDS.km));
  const allTags = await vehicleTags.getTags(interaction.guildId);
  const tagIds = vehicles.readTagSelection(interaction, allTags);

  if (!rawName) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Tu as choisi « Autre » : écris le nom du véhicule dans le champ prévu.`));
  }
  const plateError = vehicles.getPlateError(plate);
  if (plateError) return interaction.reply(ephemeralText(plateError));
  if (km === null) return interaction.reply(ephemeralText(vehicles.KM_ERROR));

  // Même nom qu'un véhicule existant (majuscules / accents près) : regroupé sous le nom existant.
  const existing = await Vehicle.find({ guildId: interaction.guildId });
  const name = existing.find((vehicle) => vehicles.sameName(vehicle.name, rawName))?.name ?? rawName;

  try {
    await Vehicle.create({ guildId: interaction.guildId, name, plate, nextServiceKm: km, tags: tagIds });
  } catch (error) {
    if (!isDuplicate(error)) throw error;
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} La plaque \`${plate}\` est déjà enregistrée.`));
  }
  const tagNames = vehicles.vehicleTagNames({ tags: tagIds }, allTags);
  logAction('BDD', `Création dans Vehicule-List : ${name} ${plate} (prochain entretien ${km} km${tagNames.length ? `, tags ${tagNames.join(', ')}` : ''}) par ${who(interaction)}`);
  logChange(interaction, 'a ajouté un véhicule', [
    detail('Véhicule', name),
    detail('Plaque', plate),
    detail('Prochain entretien', vehicles.formatKm(km)),
    ...(tagNames.length ? [detail(tagNames.length > 1 ? 'Tags' : 'Tag', tagNames.join(', '))] : []),
  ]);
  return updateVehiclePanel(interaction, { page: Number(page), focus: name });
}

/** Véhicule de ce serveur, ou null. */
async function findVehicle(interaction, id) {
  return isValidObjectId(id) ? Vehicle.findOne({ _id: id, guildId: interaction.guildId }) : null;
}

async function handleVehicleEditButton(interaction, [vehicleId, page]) {
  const vehicle = await findVehicle(interaction, vehicleId);
  if (!vehicle) {
    await updateVehiclePanel(interaction, { page: Number(page) });
    return interaction.followUp(ephemeralText(`${EMOJI.ERREUR} Ce véhicule n'existe plus : la liste a été mise à jour.`));
  }
  const all = await Vehicle.find({ guildId: interaction.guildId });
  const group = vehicles.groupVehicles(all).find((item) => vehicles.sameName(item.name, vehicle.name));
  return interaction.showModal(vehicles.buildEditModal(group, vehicleId, page, await vehicleTags.getTags(interaction.guildId)));
}

async function handleVehicleEditModal(interaction, [, page]) {
  const selection = vehicles.getEditSelection(interaction);
  if (selection.length !== 1) return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Choisis une seule plaque.`));
  const [selectedId] = selection;
  const km = vehicles.parseKm(interaction.fields.getTextInputValue(vehicles.FIELDS.km));
  if (km === null) return interaction.reply(ephemeralText(vehicles.KM_ERROR));

  const allTags = await vehicleTags.getTags(interaction.guildId);
  const tagIds = vehicles.readTagSelection(interaction, allTags, { emptyMeansUnchanged: true });

  const previous = await findVehicle(interaction, selectedId);
  const vehicle = previous
    ? await Vehicle.findOneAndUpdate(
        { _id: selectedId, guildId: interaction.guildId },
        { $set: { nextServiceKm: km, ...(tagIds ? { tags: tagIds } : {}) } },
        { returnDocument: 'after' },
      )
    : null;
  if (!vehicle) return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Ce véhicule n'existe plus.`));
  const tagsBefore = vehicles.vehicleTagNames(previous, allTags).join(', ') || 'aucun';
  const tagsAfter = vehicles.vehicleTagNames(vehicle, allTags).join(', ') || 'aucun';
  logAction('BDD', `Modification dans Vehicule-List : ${vehicle.name} ${vehicle.plate} → prochain entretien ${km} km, tags ${tagsAfter} par ${who(interaction)}`);
  const changes = [
    ...(previous.nextServiceKm !== km ? [change('Prochain entretien', vehicles.formatKm(previous.nextServiceKm), vehicles.formatKm(km))] : []),
    ...(tagsBefore !== tagsAfter ? [change('Tags', tagsBefore, tagsAfter)] : []),
  ];
  if (changes.length) logChange(interaction, 'a modifié un véhicule', [detail('Véhicule', `${vehicle.name} • ${vehicle.plate}`), ...changes]);
  return updateVehiclePanel(interaction, { page: Number(page) });
}

async function handleVehicleDeleteButton(interaction, [page]) {
  const all = await Vehicle.find({ guildId: interaction.guildId });
  if (!all.length) return updateVehiclePanel(interaction, { page: Number(page) });
  return interaction.showModal(vehicles.buildDeleteVehicleModal(all, page));
}

async function handleVehicleDeleteModal(interaction, [page]) {
  const ids = getDeleteSelection(interaction).filter(isValidObjectId);
  if (ids.length) {
    const deleted = await Vehicle.find({ _id: { $in: ids }, guildId: interaction.guildId });
    await Vehicle.deleteMany({ _id: { $in: ids }, guildId: interaction.guildId });
    if (deleted.length) {
      logAction('BDD', `Suppression dans Vehicule-List : ${deleted.map((v) => `${v.name} ${v.plate}`).join(', ')} par ${who(interaction)}`);
      logChange(
        interaction,
        `a supprimé ${count(deleted.length, 'un véhicule', 'véhicules')}`,
        deleted.map((v) => `> - \`${inline(v.name)}\` • \`${v.plate}\``),
      );
    }
  }
  return updateVehiclePanel(interaction, { page: Number(page) });
}

/* ------------------------------------------------------------------ */
/* Tags des véhicules                                                  */
/* ------------------------------------------------------------------ */

const updateTagPanel = async (interaction) => interaction.update(await vehicleTags.renderTagPanel(interaction.guildId));
const tagExists = (name) => `${EMOJI.ERREUR} Un tag « ${name} » existe déjà.`;
/** Un autre tag du serveur a déjà ce nom (majuscules ignorées). */
const tagNameTaken = async (interaction, nameKey, exceptId = null) =>
  (await VehicleTag.find({ guildId: interaction.guildId, nameKey })).some((tag) => String(tag._id) !== String(exceptId));

async function handleTagAddButton(interaction) {
  if ((await vehicleTags.getTags(interaction.guildId)).length >= vehicleTags.MAX_TAGS) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} ${vehicleTags.MAX_TAGS} tags maximum : supprimes-en un d'abord.`));
  }
  return interaction.showModal(vehicleTags.buildTagModal('vtag:addsub', 'Ajouter un tag'));
}

async function handleTagAddModal(interaction) {
  const { values, error } = vehicleTags.readTagFields(interaction.fields);
  if (error) return interaction.reply(ephemeralText(error));
  if ((await vehicleTags.getTags(interaction.guildId)).length >= vehicleTags.MAX_TAGS) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} ${vehicleTags.MAX_TAGS} tags maximum : supprimes-en un d'abord.`));
  }
  if (await tagNameTaken(interaction, values.nameKey)) return interaction.reply(ephemeralText(tagExists(values.name)));
  try {
    await VehicleTag.create({ guildId: interaction.guildId, ...values });
  } catch (createError) {
    if (!isDuplicate(createError)) throw createError;
    return interaction.reply(ephemeralText(tagExists(values.name)));
  }
  logAction('BDD', `Création dans Vehicule-Tags : ${values.name} (${values.missions.join(', ') || 'aucune mission'}) par ${who(interaction)}`);
  logChange(interaction, 'a ajouté un tag de véhicule', [detail('Tag', values.name), detail('Missions', vehicleTags.missionsText(values))]);
  return updateTagPanel(interaction);
}

/** Tag de ce serveur, ou null. */
const findTag = async (interaction, id) => (isValidObjectId(id) ? VehicleTag.findOne({ _id: id, guildId: interaction.guildId }) : null);

/** « Modifier un tag » (liste du panneau) : modal pré-rempli. */
async function handleTagEditSelect(interaction) {
  const tag = await findTag(interaction, interaction.values[0]);
  if (!tag) {
    await updateTagPanel(interaction);
    return interaction.followUp(ephemeralText(`${EMOJI.ERREUR} Ce tag n'existe plus : la liste a été mise à jour.`));
  }
  return interaction.showModal(vehicleTags.buildTagModal(`vtag:editsub:${tag._id}`, truncateTitle(`Modifier : ${tag.name}`), tag));
}

const truncateTitle = (title) => (title.length > 45 ? `${title.slice(0, 44)}…` : title);

async function handleTagEditModal(interaction, [id]) {
  const { values, error } = vehicleTags.readTagFields(interaction.fields);
  if (error) return interaction.reply(ephemeralText(error));
  const previous = await findTag(interaction, id);
  if (!previous) return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Ce tag n'existe plus.`));
  if (await tagNameTaken(interaction, values.nameKey, id)) return interaction.reply(ephemeralText(tagExists(values.name)));
  let tag;
  try {
    tag = await VehicleTag.findOneAndUpdate({ _id: id, guildId: interaction.guildId }, { $set: values }, { returnDocument: 'after' });
  } catch (updateError) {
    if (!isDuplicate(updateError)) throw updateError;
    return interaction.reply(ephemeralText(tagExists(values.name)));
  }
  if (!tag) return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Ce tag n'existe plus.`));
  const changes = [
    ...(previous.name !== tag.name ? [change('Nom', previous.name, tag.name)] : []),
    ...(vehicleTags.missionsText(previous) !== vehicleTags.missionsText(tag)
      ? [change('Missions', vehicleTags.missionsText(previous), vehicleTags.missionsText(tag))]
      : []),
  ];
  logAction('BDD', `Modification dans Vehicule-Tags : ${tag.name} (${tag.missions.join(', ') || 'aucune mission'}) par ${who(interaction)}`);
  if (changes.length) logChange(interaction, 'a modifié un tag de véhicule', [detail('Tag', tag.name), ...changes]);
  return updateTagPanel(interaction);
}

async function handleTagDeleteButton(interaction) {
  const tags = await vehicleTags.getTags(interaction.guildId);
  if (!tags.length) return updateTagPanel(interaction);
  return interaction.showModal(vehicleTags.buildDeleteTagModal(tags));
}

/** Tags supprimés : retirés aussi des véhicules qui les avaient. */
async function handleTagDeleteModal(interaction) {
  const ids = getDeleteSelection(interaction).filter(isValidObjectId);
  const deleted = ids.length ? await VehicleTag.find({ _id: { $in: ids }, guildId: interaction.guildId }) : [];
  if (deleted.length) {
    const deletedIds = new Set(deleted.map((tag) => String(tag._id)));
    await VehicleTag.deleteMany({ _id: { $in: [...deletedIds] }, guildId: interaction.guildId });
    const used = new Map();
    for (const vehicle of await Vehicle.find({ guildId: interaction.guildId })) {
      const removed = (vehicle.tags ?? []).filter((tagId) => deletedIds.has(String(tagId)));
      if (!removed.length) continue;
      removed.forEach((tagId) => used.set(String(tagId), (used.get(String(tagId)) ?? 0) + 1));
      await Vehicle.updateOne({ _id: vehicle._id }, { $set: { tags: vehicle.tags.filter((tagId) => !deletedIds.has(String(tagId))) } });
    }
    logAction('BDD', `Suppression dans Vehicule-Tags : ${deleted.map((tag) => tag.name).join(', ')} par ${who(interaction)}`);
    logChange(
      interaction,
      `a supprimé ${count(deleted.length, 'un tag de véhicule', 'tags de véhicule')}`,
      deleted.map((tag) => {
        const n = used.get(String(tag._id)) ?? 0;
        const from = n === 1 ? " • retiré d'un véhicule" : ` • retiré de ${n} véhicules`;
        return `> - \`${inline(tag.name)}\`${n ? from : ''}`;
      }),
    );
  }
  return updateTagPanel(interaction);
}

/* ------------------------------------------------------------------ */
/* Lieux de patrouille                                                 */
/* ------------------------------------------------------------------ */

/** Lieu dans un log : « > **Lieu :** 🏦 `Banque` ». */
const placeLine = (place) => `> **Lieu :** ${place.emoji ? `${place.emoji} ` : ''}\`${inline(place.name)}\``;

/** Réglages d'un lieu, lisibles. */
const placeSettings = (place) => ({
  "Quand s'y rendre": places.categoryOf(place).label,
  'Temps max / semaine':
    place.weeklyMaxMinutes === null || place.weeklyMaxMinutes === undefined
      ? 'non renseigné'
      : place.weeklyMaxMinutes === 0
        ? 'infini'
        : places.formatHours(place.weeklyMaxMinutes),
  'Temps max par passage': place.visitMaxMinutes ? `${place.visitMaxMinutes} min` : 'pas de limite',
});

/** Détails d'un lieu ajouté. */
const placeDetails = (place) => [placeLine(place), ...Object.entries(placeSettings(place)).map(([label, value]) => detail(label, value))];

/** Réglages modifiés d'un lieu (avant → après). */
function placeChanges(before, after) {
  const lines = [];
  if (before.name !== after.name) lines.push(change('Nom', before.name, after.name));
  if ((before.emoji ?? '') !== (after.emoji ?? '')) lines.push(`> **Émoji :** ${before.emoji || 'aucun'} → ${after.emoji || 'aucun'}`);
  const [old, now] = [placeSettings(before), placeSettings(after)];
  for (const label of Object.keys(now)) if (old[label] !== now[label]) lines.push(change(label, old[label], now[label]));
  return lines;
}

const updatePlacePanel = async (interaction) => interaction.update(await places.renderPlacePanel(interaction.guildId));

const handlePlaceAddButton = (interaction) => interaction.showModal(places.buildAddPlaceModal());

async function handlePlaceAddModal(interaction) {
  const { values, error } = places.readPlaceFields(interaction.fields);
  if (error) return interaction.reply(ephemeralText(`${error}\nLe lieu n'a pas été ajouté.`));
  try {
    await PatrolPlace.create({ guildId: interaction.guildId, ...values });
  } catch (createError) {
    if (!isDuplicate(createError)) throw createError;
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Le lieu « ${values.name} » est déjà enregistré.`));
  }
  logChange(interaction, 'a ajouté un lieu de patrouille', placeDetails(values));
  logAction('BDD', `Création dans Patrouille-Lieux : ${values.emoji} ${values.name} (${values.when}, ${values.weeklyMaxMinutes} min / semaine, ${values.visitMaxMinutes ?? 'pas de limite'} par passage) par ${who(interaction)}`);
  return updatePlacePanel(interaction);
}

/**
 * Bouton ✏️ d'une catégorie : nouveau message avec la liste des entreprises de cette catégorie.
 * Le panneau est retenu pour être mis à jour après une modification.
 */
async function handlePlacePen(interaction, [categoryValue]) {
  await interaction.deferUpdate();
  const key = places.rememberPanel(interaction);
  return interaction.followUp(ephemeralPanel(await places.renderPenMessage(interaction.guildId, categoryValue, key)));
}

/** Met à jour le message ✏️ (avec un message) et le panneau « Lieux de patrouille ». */
async function updatePenMessage(interaction, categoryValue, key, notice) {
  await interaction.update(await places.renderPenMessage(interaction.guildId, categoryValue, key, notice));
  await places.refreshPanel(key, interaction.guildId);
}

/** Entreprise choisie dans la liste du message ✏️ : modal de modification. */
async function handlePlacePick(interaction, [categoryValue, key]) {
  const [placeId] = interaction.values;
  const place = isValidObjectId(placeId) ? await PatrolPlace.findOne({ _id: placeId, guildId: interaction.guildId }) : null;
  if (!place) return updatePenMessage(interaction, categoryValue, key, `${EMOJI.ERREUR} Ce lieu n'existe plus : la liste a été mise à jour.`);
  return interaction.showModal(places.buildEditPlaceModal(place, categoryValue, key));
}

async function handlePlaceEditModal(interaction, [placeId, categoryValue, key]) {
  const { values, error } = places.readPlaceFields(interaction.fields);
  if (error) return interaction.reply(ephemeralText(`${error}\nLe lieu n'a pas été modifié.`));
  const duplicateMessage = `${EMOJI.ERREUR} Un autre lieu s'appelle déjà « ${values.name} ». Le lieu n'a pas été modifié.`;
  const sameName = await PatrolPlace.findOne({ guildId: interaction.guildId, nameKey: values.nameKey });
  if (sameName && String(sameName._id) !== placeId) {
    return interaction.reply(ephemeralText(duplicateMessage));
  }
  const previous = isValidObjectId(placeId) ? await PatrolPlace.findOne({ _id: placeId, guildId: interaction.guildId }) : null;
  let place;
  try {
    place = previous
      ? await PatrolPlace.findOneAndUpdate({ _id: placeId, guildId: interaction.guildId }, { $set: values }, { returnDocument: 'after' })
      : null;
  } catch (updateError) {
    if (!isDuplicate(updateError)) throw updateError;
    return interaction.reply(ephemeralText(duplicateMessage));
  }
  if (!place) return updatePenMessage(interaction, categoryValue, key, `${EMOJI.ERREUR} Ce lieu n'existe plus : la liste a été mise à jour.`);
  const changes = placeChanges(previous, place);
  if (changes.length) logChange(interaction, 'a modifié un lieu de patrouille', [placeLine(place), ...changes]);
  logAction('BDD', `Modification dans Patrouille-Lieux : ${place.emoji} ${place.name} (${place.when}, ${place.weeklyMaxMinutes} min / semaine, ${place.visitMaxMinutes ?? 'pas de limite'} par passage) par ${who(interaction)}`);
  return updatePenMessage(interaction, categoryValue, key, `${EMOJI.SUCCES} « ${place.name} » modifié.`);
}

/** « Supprimer » du message ✏️ : lieux de la catégorie à cocher. */
async function handlePlacePenDelete(interaction, [categoryValue, key]) {
  const inCategory = (await PatrolPlace.find({ guildId: interaction.guildId })).filter(
    (place) => places.categoryOf(place).value === categoryValue,
  );
  if (!inCategory.length) return updatePenMessage(interaction, categoryValue, key);
  return interaction.showModal(places.buildDeletePlaceModal(inCategory, categoryValue, key));
}

async function handlePlacePenDeleteModal(interaction, [categoryValue, key]) {
  const ids = getDeleteSelection(interaction).filter(isValidObjectId);
  let notice;
  if (ids.length) {
    const deleted = await PatrolPlace.find({ _id: { $in: ids }, guildId: interaction.guildId });
    await PatrolPlace.deleteMany({ _id: { $in: ids }, guildId: interaction.guildId });
    if (deleted.length) {
      logAction('BDD', `Suppression dans Patrouille-Lieux : ${deleted.map((p) => p.name).join(', ')} par ${who(interaction)}`);
      logChange(interaction, `a supprimé ${count(deleted.length, 'un lieu de patrouille', 'lieux de patrouille')}`, deleted.map(placeLine));
      notice = `${EMOJI.SUCCES} Supprimé(s) : ${deleted.map((p) => `« ${p.name} »`).join(', ')}.`;
    }
  }
  return updatePenMessage(interaction, categoryValue, key, notice);
}

/* ------------------------------------------------------------------ */
/* Séparateurs                                                         */
/* ------------------------------------------------------------------ */

const updateSeparatorPanel = async (interaction) => interaction.update(await separators.renderSeparatorPanel(interaction.guild));

const handleSeparatorAddButton = (interaction) => interaction.showModal(separators.buildAddSeparatorModal());

/** « un salon », « 2 fils », « un salon et un fil »… (ajoutés ou retirés). */
function kindsText(channels) {
  const salons = channels.filter((channel) => channel.kind !== 'fil').length;
  const fils = channels.length - salons;
  return [salons && count(salons, 'un salon', 'salons'), fils && count(fils, 'un fil', 'fils')].filter(Boolean).join(' et ');
}

/** Salon ou fil (type choisi + identifiant) : vérifié (existe, bon type, le bot le voit et peut y écrire), puis ajouté. */
async function handleSeparatorAddModal(interaction) {
  const [kind] = interaction.fields.getStringSelectValues(separators.KIND_FIELD);
  const value = interaction.fields.getTextInputValue(separators.ID_FIELD);
  const { channel, error } = await separators.checkSeparatorChannel(interaction.client, interaction.guildId, kind, value);
  if (error) return interaction.reply(ephemeralText(`${EMOJI.ERREUR} ${error}`));
  const filter = { guildId: interaction.guildId, channelId: channel.id };
  const known = await SeparatorChannel.findOne(filter);
  if (known) {
    // Déjà dans la liste : rien n'est ajouté (type enregistré s'il manquait, pour les salons ajoutés avant).
    if (!known.kind) await SeparatorChannel.updateOne(filter, { $set: { kind } });
    return interaction.reply(
      ephemeralText(`${EMOJI.INFO} ${kind === 'fil' ? 'Ce fil' : 'Ce salon'} (<#${channel.id}>) est déjà dans la liste des séparateurs.`),
    );
  }
  await SeparatorChannel.findOneAndUpdate(filter, { $set: { kind } }, { upsert: true });
  logAction('BDD', `Ajout dans Separateur-Salons : ${kind} ${channel.id} par ${who(interaction)}`);
  logChange(interaction, `a ajouté ${kindsText([{ kind }])} aux séparateurs`, [`> - <#${channel.id}>`]);
  return updateSeparatorPanel(interaction);
}

async function handleSeparatorDeleteButton(interaction) {
  const channels = await separators.getSeparatorChannels(interaction.guild);
  if (!channels.length) return updateSeparatorPanel(interaction);
  return interaction.showModal(separators.buildDeleteSeparatorModal(channels));
}

async function handleSeparatorDeleteModal(interaction) {
  const ids = getDeleteSelection(interaction);
  if (ids.length) {
    const removed = (await separators.getSeparatorChannels(interaction.guild)).filter((channel) => ids.includes(channel.id));
    const { deletedCount } = await SeparatorChannel.deleteMany({ guildId: interaction.guildId, channelId: { $in: ids } });
    if (deletedCount && removed.length) {
      logAction('BDD', `Suppression dans Separateur-Salons : ${ids.join(', ')} par ${who(interaction)}`);
      logChange(
        interaction,
        `a retiré ${kindsText(removed)} des séparateurs`,
        removed.map((channel) => `> - **${channel.kind === 'fil' ? 'Fil' : 'Salon'} :** <#${channel.id}>`),
      );
    }
  }
  return updateSeparatorPanel(interaction);
}

/** « Tester les séparateurs » : envoi maintenant dans les salons de la liste (file des actions, priorité 2) + rapport. */
async function handleSeparatorTestButton(interaction) {
  // Message de chargement (visible uniquement par soi), remplacé par le rapport une fois les envois faits.
  await interaction.reply(ephemeralText(`${EMOJI.ATTENTE} Envoi des séparateurs de test en cours…`));
  try {
    const report = await enqueue(PRIORITY.POST, `Tester les séparateurs (${who(interaction)})`, () =>
      sendSeparators(interaction.client, { guildId: interaction.guildId, test: true }),
    );
    logAction('Séparateurs', `Test lancé par ${who(interaction)} : ${report.filter((e) => e.status === 'sent').length}/${report.length} salon(s) OK`);
    return interaction.editReply(separators.renderTestReport(report));
  } catch (error) {
    console.error('[Séparateurs] Test impossible :', error);
    return interaction.editReply(textMessage(`${EMOJI.ERREUR} Test impossible : ${error.message}`));
  }
}

/**
 * « Supprimer les séparateurs de test » (sur le rapport du test) : messages envoyés par « Tester les séparateurs »
 * (file des actions, priorité 5). Le rapport est remplacé par un message de chargement, puis par le résultat.
 */
async function handleSeparatorTestDeleteButton(interaction) {
  await interaction.update(textMessage(`${EMOJI.ATTENTE} Suppression des séparateurs de test en cours…`));
  let deleted;
  let failed;
  try {
    ({ deleted, failed } = await enqueue(PRIORITY.CLEANUP, `Supprimer les séparateurs de test (${who(interaction)})`, () =>
      deleteTestSeparators(interaction.client, interaction.guildId),
    ));
  } catch (error) {
    console.error('[Séparateurs] Suppression des séparateurs de test impossible :', error);
    return interaction.editReply(
      textMessage(`${EMOJI.ERREUR} Suppression impossible : ${error.message}`, { buttons: [separators.testDeleteButton()] }),
    );
  }
  logAction('Séparateurs', `${deleted} séparateur(s) de test supprimé(s) par ${who(interaction)}${failed ? `, ${failed} impossible(s)` : ''}`);
  const lines = [
    deleted ? `${EMOJI.SUPPRESSION} ${deleted} séparateur(s) de test supprimé(s).` : `${EMOJI.INFO} Aucun séparateur de test à supprimer.`,
    ...(failed ? [`${EMOJI.ERREUR} ${failed} n'ont pas pu être supprimé(s) (droits du bot ?) : réessaie plus tard.`] : []),
  ];
  // Échec : le bouton reste pour réessayer.
  return interaction.editReply(textMessage(lines.join('\n'), { buttons: failed ? [separators.testDeleteButton()] : [] }));
}

async function handleSeparatorTextButton(interaction) {
  return interaction.showModal(separators.buildSeparatorTextModal(await separators.getSeparatorText(interaction.guildId)));
}

async function handleSeparatorTextModal(interaction) {
  const value = interaction.fields.getTextInputValue(separators.TEXT_FIELD).trim();
  if (!value) return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Le texte ne peut pas être vide.`));
  const previous = await separators.getSeparatorText(interaction.guildId);
  await SeparatorText.findOneAndUpdate({ guildId: interaction.guildId }, { $set: { text: value } }, { upsert: true });
  logAction('BDD', `Texte des séparateurs modifié par ${who(interaction)} (${value.length} caractères)`);
  if (previous !== value) {
    logChange(interaction, 'a modifié le texte des séparateurs', [
      `> **Ancien texte :** ${previous ? `\`${inline(previous, 1500)}\`` : 'aucun'}`,
      `> **Nouveau texte :** \`${inline(value, 1500)}\``,
    ]);
  }
  return updateSeparatorPanel(interaction);
}

/* ------------------------------------------------------------------ */
/* Superviseurs ATM                                                    */
/* ------------------------------------------------------------------ */

const updateSupervisorPanel = async (interaction) => interaction.update(await supervisors.renderSupervisorPanel(interaction.guild));

/** Rôle CO ATM (obligatoire pour être superviseur), ou null après avoir répondu à l'utilisateur. */
async function getCoAtmRole(interaction) {
  const roleId = config.roles.coAtm;
  if (!roleId) {
    await interaction.reply(ephemeralText(`${EMOJI.ERREUR} Le rôle CO ATM n'est pas configuré (\`BOBCAT_CO_ATM_ROLE_ID\` dans le .env).`));
    return null;
  }
  const role = interaction.guild.roles.cache.get(roleId);
  if (!role) await interaction.reply(ephemeralText(`${EMOJI.ERREUR} Le rôle CO ATM configuré est introuvable sur ce serveur.`));
  return role ?? null;
}

/** « Ajouter un superviseur » : seuls les membres ayant le rôle CO ATM sont proposés. */
async function handleSupervisorAddButton(interaction) {
  const role = await getCoAtmRole(interaction);
  if (!role) return;
  const candidates = await supervisors.getSupervisorCandidates(interaction.guild, role);
  if (!candidates.length) {
    const hasMembers = role.members.some((member) => !member.user.bot);
    return interaction.reply(
      ephemeralText(
        hasMembers
          ? `${EMOJI.INFO} Tous les membres ayant le rôle « ${role.name} » sont déjà superviseurs.`
          : `${EMOJI.ERREUR} Aucun membre n'a le rôle « ${role.name} ».`,
      ),
    );
  }
  return interaction.showModal(supervisors.buildAddSupervisorModal(candidates, role.name));
}

/** Membres choisis : ajoutés s'ils ont toujours le rôle CO ATM ; les autres sont signalés sous le panneau. */
async function handleSupervisorAddModal(interaction) {
  const role = await getCoAtmRole(interaction);
  if (!role) return;
  const { guild, guildId } = interaction;
  const ids = supervisors.getAddSelection(interaction);
  const members = await Promise.all(ids.map(async (userId) => guild.members.cache.get(userId) ?? guild.members.fetch?.(userId).catch(() => null)));
  const added = members.filter((member) => member && !member.user.bot && member.roles.cache.has(role.id));
  const refused = ids.filter((userId) => !added.some((member) => member.id === userId));
  if (added.length) {
    const known = new Set((await Supervisor.find({ guildId, userId: { $in: added.map((m) => m.id) } })).map((e) => e.userId));
    const fresh = added.filter((member) => !known.has(member.id));
    await Supervisor.bulkWrite(
      added.map((member) => ({
        updateOne: {
          filter: { guildId, userId: member.id },
          update: { $set: { name: member.displayName, roleLostAt: null } },
          upsert: true,
        },
      })),
    );
    logAction('BDD', `Ajout dans ATM-Superviseur : ${added.map((m) => `${m.displayName} (${m.id})`).join(', ')} par ${who(interaction)}`);
    if (fresh.length) {
      logChange(
        interaction,
        `a ajouté ${count(fresh.length, 'un superviseur', 'superviseurs')}`,
        fresh.map((member) => memberLine(member.id, member.displayName)),
      );
    }
  }
  await updateSupervisorPanel(interaction);
  if (refused.length) {
    return interaction.followUp(
      ephemeralText(`${EMOJI.ERREUR} Pas ajouté(s), faute du rôle « ${role.name} » : ${refused.map((userId) => `<@${userId}>`).join(', ')}.`),
    );
  }
}

async function handleSupervisorDeleteButton(interaction) {
  const list = await supervisors.getSupervisors(interaction.guild);
  if (!list.length) return updateSupervisorPanel(interaction);
  return interaction.showModal(supervisors.buildDeleteSupervisorModal(list));
}

async function handleSupervisorDeleteModal(interaction) {
  const ids = getDeleteSelection(interaction);
  if (ids.length) {
    const removed = await Supervisor.find({ guildId: interaction.guildId, userId: { $in: ids } });
    const { deletedCount } = await Supervisor.deleteMany({ guildId: interaction.guildId, userId: { $in: ids } });
    if (deletedCount) {
      logAction('BDD', `Suppression dans ATM-Superviseur : ${ids.join(', ')} par ${who(interaction)}`);
      logChange(
        interaction,
        `a retiré ${count(removed.length, 'un superviseur', 'superviseurs')}`,
        removed.map((entry) => memberLine(entry.userId, interaction.guild.members.cache.get(entry.userId)?.displayName ?? entry.name)),
      );
    }
  }
  return updateSupervisorPanel(interaction);
}

/* ------------------------------------------------------------------ */
/* Statut du bot                                                       */
/* ------------------------------------------------------------------ */

const updateBotPresencePanel = async (interaction) => interaction.update(await botPresence.renderBotPresencePanel());

/** Liste « Statut » : appliqué tout de suite et enregistré (remis à chaque redémarrage du bot). */
async function handleBotStatusSelect(interaction) {
  const [status] = interaction.values;
  if (!botPresence.STATUS_CHOICES.some((choice) => choice.value === status)) {
    return interaction.reply(ephemeralText(`${EMOJI.ERREUR} Statut inconnu.`));
  }
  const previous = await botPresence.getPresenceSettings();
  const settings = await botPresence.savePresenceSettings({ status });
  botPresence.applyPresence(interaction.client, settings);
  logAction('Bot', `Statut du bot : ${status} (${who(interaction)})`);
  if (previous.status !== status) {
    logChange(interaction, 'a modifié le statut du bot', [
      `> **Statut :** ${botPresence.statusLabel(previous.status)} → ${botPresence.statusLabel(status)}`,
    ]);
    logAction('BDD', `Modification dans Bot-Statut : statut ${status} par ${who(interaction)}`);
  }
  return updateBotPresencePanel(interaction);
}

async function handleBotCustomStatusButton(interaction) {
  return interaction.showModal(botPresence.buildCustomStatusModal(await botPresence.getPresenceSettings()));
}

/** Modal « Modifier le statut personnalisé » : appliqué tout de suite et enregistré (vide = retiré). */
async function handleBotCustomStatusModal(interaction) {
  const customStatus = botPresence.readCustomStatus(interaction.fields);
  const previous = await botPresence.getPresenceSettings();
  const settings = await botPresence.savePresenceSettings({ customStatus });
  botPresence.applyPresence(interaction.client, settings);
  if (previous.customStatus !== customStatus) {
    const show = (value) => (value ? `\`${value}\`` : 'aucun');
    logChange(interaction, 'a modifié le statut personnalisé du bot', [
      `> **Avant :** ${show(previous.customStatus)}`,
      `> **Après :** ${show(customStatus)}`,
    ]);
    logAction('BDD', `Modification dans Bot-Statut : statut personnalisé « ${customStatus ?? ''} » par ${who(interaction)}`);
  }
  return updateBotPresencePanel(interaction);
}

async function handleBotActivityButton(interaction) {
  return interaction.showModal(botPresence.buildActivityModal(await botPresence.getPresenceSettings()));
}

/** Modal « Modifier l'activité » : appliquée tout de suite et enregistrée. */
async function handleBotActivityModal(interaction) {
  const { values, error } = botPresence.readActivityFields(interaction.fields);
  if (error) return interaction.reply(ephemeralText(`${error}
L'activité n'a pas été modifiée.`));
  const previous = await botPresence.getPresenceSettings();
  const settings = await botPresence.savePresenceSettings(values);
  botPresence.applyPresence(interaction.client, settings);
  const before = botPresence.activityLabel(previous) ?? 'aucune';
  const after = botPresence.activityLabel(settings) ?? 'aucune';
  if (before !== after) {
    logChange(interaction, "a modifié l'activité du bot", [`> **Avant :** ${before}`, `> **Après :** ${after}`]);
    logAction('BDD', `Modification dans Bot-Statut : activité « ${after.replace(/\*\*/g, '')} » par ${who(interaction)}`);
  }
  return updateBotPresencePanel(interaction);
}

module.exports = {
  handleTagAddButton,
  handleTagAddModal,
  handleTagDeleteButton,
  handleTagDeleteModal,
  handleTagEditModal,
  handleTagEditSelect,
  handleBotStatusSelect,
  handleBotActivityButton,
  handleBotActivityModal,
  handleBotCustomStatusButton,
  handleBotCustomStatusModal,
  handleSupervisorAddButton,
  handleSupervisorAddModal,
  handleSupervisorDeleteButton,
  handleSupervisorDeleteModal,
  handleGestionMenu,
  handleVehiclePage,
  handleVehicleAddButton,
  handleVehicleAddModal,
  handleVehicleEditButton,
  handleVehicleEditModal,
  handleVehicleDeleteButton,
  handleVehicleDeleteModal,
  handlePlaceAddButton,
  handlePlaceAddModal,
  handlePlacePen,
  handlePlacePick,
  handlePlaceEditModal,
  handlePlacePenDelete,
  handlePlacePenDeleteModal,
  handleSeparatorAddButton,
  handleSeparatorAddModal,
  handleSeparatorDeleteButton,
  handleSeparatorDeleteModal,
  handleSeparatorTestButton,
  handleSeparatorTestDeleteButton,
  handleSeparatorTextButton,
  handleSeparatorTextModal,
};
