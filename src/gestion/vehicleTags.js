const { ActionRowBuilder, ButtonStyle, ContainerBuilder, LabelBuilder, ModalBuilder, StringSelectMenuBuilder } = require('discord.js');
const Vehicle = require('../models/Vehicle');
const VehicleTag = require('../models/VehicleTag');
const { separator } = require('../utils/v2');
const { startupNote } = require('../utils/startup');
const EMOJI = require('../emoji');
const { MAX_OPTIONS, button, buildDeleteModal, collator, normalizeSpaces, section, text, textField, truncate } = require('./ui');
const { gestionMessage } = require('./menu');

/** Missions possibles d'un tag : où les véhicules de ce tag sont proposés. */
const MISSIONS = [{ value: 'atm', label: 'Session ATM', description: 'Véhicules proposés dans /atm' }];
const missionLabel = (value) => MISSIONS.find((mission) => mission.value === value)?.label ?? value;

const MAX_TAG_NAME = 30;
/** Un tag se choisit dans une liste de la fiche du véhicule : 25 tags au plus. */
const MAX_TAGS = MAX_OPTIONS;
const FIELDS = { name: 'nom', missions: 'missions' };

/** Tags du serveur, triés par nom. */
const getTags = async (guildId) => (await VehicleTag.find({ guildId })).sort((a, b) => collator.compare(a.name, b.name));

/** « Session ATM » (missions du tag), ou « Aucune mission ». */
const missionsText = (tag) => (tag.missions?.length ? tag.missions.map(missionLabel).join(', ') : 'Aucune mission');

/** Tags (identifiants) dont une des missions est `mission`. */
const tagIdsForMission = async (guildId, mission) => (await VehicleTag.find({ guildId, missions: mission })).map((tag) => tag._id);

/**
 * Panneau « Tags des véhicules » : liste des tags avec leurs missions et leur nombre de véhicules,
 * « Ajouter un tag », « Modifier un tag » (liste) et « Supprimer un tag ».
 */
async function renderTagPanel(guildId) {
  const tags = await getTags(guildId);
  const vehicles = await Vehicle.find({ guildId });
  const usage = (tag) => vehicles.filter((vehicle) => (vehicle.tags ?? []).some((id) => String(id) === String(tag._id))).length;
  const container = new ContainerBuilder()
    .addSectionComponents(
      section(
        '## Tags des véhicules\nLes missions d\'un tag indiquent où ses véhicules sont proposés (un véhicule peut avoir plusieurs tags).',
        button('vtag:add', 'Ajouter un tag', ButtonStyle.Success).setDisabled(tags.length >= MAX_TAGS),
      ),
    )
    .addSeparatorComponents(separator())
    .addTextDisplayComponents(
      text(
        tags.length
          ? tags
              .map((tag) => {
                const count = usage(tag);
                return `### ${tag.name}\n> **Missions :** ${missionsText(tag)}\n> **Véhicules :** ${count ? `${count} véhicule${count > 1 ? 's' : ''}` : 'aucun'}`;
              })
              .join('\n')
          : 'Aucun tag enregistré.',
      ),
    )
    .addSeparatorComponents(separator());
  if (tags.length) {
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId('vtag:edit')
          .setPlaceholder('Modifier un tag')
          .addOptions(tags.map((tag) => ({ label: truncate(tag.name, 100), value: String(tag._id), description: truncate(missionsText(tag), 100) }))),
      ),
    );
  }
  container.addActionRowComponents(
    new ActionRowBuilder().addComponents(button('vtag:del', 'Supprimer un tag', ButtonStyle.Danger).setDisabled(!tags.length)),
  );
  return gestionMessage('tags', container);
}

/** Modal d'un tag : nom et missions (pré-remplis pour « Modifier un tag »). */
function buildTagModal(customId, title, tag = null) {
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(title)
    .addLabelComponents(
      textField('Nom du tag', FIELDS.name, { placeholder: 'Ex. : ATM', maxLength: MAX_TAG_NAME, value: tag?.name }),
      new LabelBuilder()
        .setLabel('Missions')
        .setDescription('Missions pour lesquelles les véhicules de ce tag sont utiles.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId(FIELDS.missions)
            .setPlaceholder('Aucune mission')
            .setRequired(false)
            .setMinValues(0)
            .setMaxValues(MISSIONS.length)
            .addOptions(MISSIONS.map((mission) => ({ ...mission, default: Boolean(tag?.missions?.includes(mission.value)) }))),
        ),
    );
}

/** Nom et missions du modal d'un tag → { values } ou { error }. */
function readTagFields(fields) {
  const name = normalizeSpaces(fields.getTextInputValue(FIELDS.name));
  if (!name) return { error: `${EMOJI.ERREUR} Indique le nom du tag.` };
  const missions = (fields.fields.get(FIELDS.missions)?.values ?? []).filter((value) => MISSIONS.some((mission) => mission.value === value));
  return { values: { name, nameKey: name.toLocaleLowerCase('fr'), missions } };
}

/** « Supprimer un tag » : tags à supprimer (retirés aussi des véhicules). */
const buildDeleteTagModal = (tags) =>
  buildDeleteModal({
    customId: 'vtag:delsub',
    title: 'Supprimer des tags',
    label: 'Tags',
    options: tags.map((tag) => ({ label: tag.name, value: String(tag._id), description: truncate(missionsText(tag), 100) })),
  });

/**
 * Ancien tag unique des véhicules (« atm ») : converti en tag « ATM » (mission Session ATM), une fois, au démarrage.
 */
async function migrateVehicleTags() {
  const legacy = await Vehicle.find({ tag: 'atm' });
  for (const guildId of new Set(legacy.map((vehicle) => vehicle.guildId))) {
    const tag =
      (await VehicleTag.findOne({ guildId, nameKey: 'atm' })) ?? (await VehicleTag.create({ guildId, name: 'ATM', nameKey: 'atm', missions: ['atm'] }));
    const vehicles = legacy.filter((vehicle) => vehicle.guildId === guildId);
    for (const vehicle of vehicles) {
      await Vehicle.updateOne({ _id: vehicle._id }, { $addToSet: { tags: tag._id }, $set: { tag: null } });
    }
    startupNote('BDD', `Tag « ATM » des véhicules converti (mission Session ATM) : ${vehicles.length} véhicule(s)`);
  }
}

module.exports = {
  FIELDS,
  MAX_TAGS,
  MISSIONS,
  buildDeleteTagModal,
  buildTagModal,
  getTags,
  migrateVehicleTags,
  missionLabel,
  missionsText,
  readTagFields,
  renderTagPanel,
  tagIdsForMission,
};
