const {
  FileUploadBuilder,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { CANCEL_REASONS, MAX_MALLETTES, TENUES, VEHICLE_OTHER } = require('./constants');
const { FIELDS, selectLabel, truncate, vehicleOtherInput } = require('./modals');

const MALLETTE_CHOICES = Array.from({ length: MAX_MALLETTES }, (_, i) => ({
  value: String(i + 1),
  label: `${i + 1} mallette${i ? 's' : ''}`,
}));

/**
 * Modal « Annuler » : raison (liste) + précision obligatoire si « Autre ».
 * @param {string} source "panel" (panneau ⚙️) ou "check" (question du salon CO-ATM)
 */
function buildCancelModal(session, source) {
  return new ModalBuilder()
    .setCustomId(`atm:pcancelsub:${session._id}:${source}`)
    .setTitle('Annuler la session ATM')
    .addLabelComponents(
      selectLabel("Raison de l'annulation", FIELDS.cancelReason, CANCEL_REASONS, 'Sélectionne une raison'),
      new LabelBuilder()
        .setLabel('Raison « Autre »')
        .setDescription('Obligatoire si la raison sélectionnée est « Autre ».')
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(FIELDS.cancelDetails)
            .setStyle(TextInputStyle.Paragraph)
            .setPlaceholder('Obligatoire si la raison est « Autre » : précise la raison ici.')
            .setMaxLength(300)
            .setRequired(false),
        ),
    );
}

/**
 * Modal « Dispatching » (1/2) : agents ayant voté « Je suis disponible ».
 * @param {{ label: string, value: string, default: boolean }[]} options
 * @param {{ vehicleSeats: number, maxAgents: number }} slots
 */
function buildDispatchModal(session, options, slots) {
  const description = `Entre 1 et ${slots.maxAgents} : ${slots.vehicleSeats} dans le véhicule, le ${slots.maxAgents}e en U2R.`;
  return new ModalBuilder()
    .setCustomId(`atm:pdispatchsub:${session._id}`)
    .setTitle('Dispatching')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Agents sur la session')
        .setDescription(truncate(description, 100))
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId(FIELDS.agents)
            .setPlaceholder('Sélectionne les agents')
            .setRequired(true)
            .setMinValues(1)
            .setMaxValues(Math.min(slots.maxAgents, options.length))
            .addOptions(options),
        ),
    );
}

/** Listes des agents à la main (25 par liste, 5 listes au maximum). */
const MANUAL_FIELDS = Array.from({ length: 5 }, (_, i) => `${FIELDS.manualAgents}_${i + 1}`);

/**
 * Modal « Gérer les agents à la main » de l'aperçu de /atm : membres ayant le rôle employés (pas les bots),
 * qu'ils aient voté ou non. Laisser vide : la session sera dispatchée à partir des votes.
 * @param {{ label: string, value: string }[]} employees
 * @param {string[]} selectedIds Agents déjà choisis.
 * @param {{ vehicleSeats: number, maxAgents: number }} slots
 */
function buildManualAgentsModal(draft, employees, selectedIds, slots) {
  const chunks = [];
  for (let i = 0; i < Math.min(employees.length, 25 * MANUAL_FIELDS.length); i += 25) chunks.push(employees.slice(i, i + 25));
  const modal = new ModalBuilder().setCustomId(`atm:manualsub:${draft._id}`).setTitle('Agents à la main');
  chunks.forEach((chunk, i) => {
    const label = new LabelBuilder()
      .setLabel(chunks.length > 1 ? `Agents (${i + 1}/${chunks.length})` : 'Agents')
      .setStringSelectMenuComponent(
        new StringSelectMenuBuilder()
          .setCustomId(MANUAL_FIELDS[i])
          .setPlaceholder('Sélectionne les agents')
          .setRequired(false)
          .setMinValues(0)
          .setMaxValues(Math.min(chunk.length, slots.maxAgents))
          .addOptions(chunk.map((option) => ({ ...option, default: selectedIds.includes(option.value) }))),
      );
    if (i === 0) {
      label.setDescription(
        truncate(`Jusqu'à ${slots.maxAgents} : ${slots.vehicleSeats} dans le véhicule, le ${slots.maxAgents}e en U2R. Vide = dispatch par les votes.`, 100),
      );
    }
    modal.addLabelComponents(label);
  });
  return modal;
}

/** Agents choisis dans le modal « Gérer les agents à la main ». */
const getManualSelection = (interaction) => [
  ...new Set(MANUAL_FIELDS.flatMap((id) => interaction.fields.fields.get(id)?.values ?? [])),
];

/**
 * Modal « Dispatching » (2/2) : conducteur, et U2R si un agent part en moto.
 * @param {{ label: string, value: string }[]} agents Agents sélectionnés.
 * @param {{ label: string, value: string }[] | null} bikers Agents pouvant être en moto (null : pas de moto).
 */
function buildDriverModal(session, agents, bikers, customId = `atm:pdriversub:${session._id}`, selected = {}) {
  const modal = new ModalBuilder()
    .setCustomId(customId)
    .setTitle('Rôles des agents')
    .addLabelComponents(
      selectLabel('Sélectionne le conducteur dans cette liste', FIELDS.driver, agents, 'Conducteur', selected.driverId),
    );
  if (bikers) {
    modal.addLabelComponents(selectLabel("Sélectionne l'U2R dans cette liste", FIELDS.moto, bikers, 'U2R', selected.motoId));
  }
  return modal;
}

/** Champs des modals de gestion des agents (panneau ⚙️). */
const AGENT_FIELDS = {
  agent: 'agent',
  reason: 'raison_agent',
  vote: 'agent_vote',
  employees: ['agent_employe_1', 'agent_employe_2', 'agent_employe_3'],
};

/**
 * Modal de gestion d'un agent du panneau ⚙️ (Remplacer / Retirer / Ajouter un agent) :
 * - `agents` : liste de l'agent concerné (à remplacer ou à retirer) ;
 * - `reason` : champ « Raison » ;
 * - `voters` / `employees` : la personne à mettre sur le dispatch, parmi ceux qui ont voté puis parmi les
 *   employés (une seule personne au total). Un modal a 5 champs au maximum : les employés au-delà sont omis.
 * @param {{ customId: string, title: string, agentsLabel?: string, agents?: object[], reason?: boolean,
 *   pickLabel?: string, voters?: object[], employees?: object[] }} params
 */
function buildAgentModal({ customId, title, agentsLabel, agents, reason = false, pickLabel = 'Agent', voters = [], employees = [] }) {
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title);
  const labels = [];
  if (agents) labels.push(selectLabel(agentsLabel, AGENT_FIELDS.agent, agents, "Sélectionne l'agent"));
  if (reason) {
    labels.push(
      new LabelBuilder()
        .setLabel('Raison')
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(AGENT_FIELDS.reason)
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('Ex. : plus disponible')
            .setMaxLength(200)
            .setRequired(true),
        ),
    );
  }

  const pickSelect = (customId, options) =>
    new StringSelectMenuBuilder()
      .setCustomId(customId)
      .setPlaceholder('Sélectionne une personne')
      .setRequired(false)
      .setMinValues(0)
      .setMaxValues(1)
      .addOptions(options);
  const picks = [];
  if (voters.length) {
    picks.push(new LabelBuilder().setLabel(`${pickLabel} parmi les votes`).setStringSelectMenuComponent(pickSelect(AGENT_FIELDS.vote, voters.slice(0, 25))));
  }
  const chunks = [];
  for (let i = 0; i < employees.length && chunks.length < AGENT_FIELDS.employees.length; i += 25) chunks.push(employees.slice(i, i + 25));
  const room = 5 - labels.length - picks.length;
  chunks.slice(0, room).forEach((chunk, i, list) => {
    picks.push(
      new LabelBuilder()
        .setLabel(list.length > 1 ? `${pickLabel} parmi les employés (${i + 1}/${list.length})` : `${pickLabel} parmi les employés`)
        .setStringSelectMenuComponent(pickSelect(AGENT_FIELDS.employees[i], chunk)),
    );
  });
  if (picks.length > 1) picks[0].setDescription('Choisis une seule personne, dans une des listes.');
  return modal.addLabelComponents(...labels, ...picks);
}

/** Personne(s) choisie(s) dans les listes « parmi les votes » / « parmi les employés ». */
const getPickedAgents = (interaction) => [
  ...new Set([AGENT_FIELDS.vote, ...AGENT_FIELDS.employees].flatMap((id) => interaction.fields.fields.get(id)?.values ?? [])),
];

/**
 * Modal « Modifier les informations » du panneau ⚙️ : radio, véhicule et tenue.
 * @param {{ radios: object[], vehicles: object[] }} choices Radios et véhicules encore disponibles à cette heure-là.
 */
function buildSessionInfoModal(session, choices) {
  // Véhicule ATM de la liste : pré-sélectionné ; sinon « Autre » avec sa plaque.
  const preset = choices.vehicles.find((vehicle) => vehicle.value !== VEHICLE_OTHER && vehicle.value === session.vehicle);
  return new ModalBuilder()
    .setCustomId(`atm:pinfosub:${session._id}`)
    .setTitle('Informations de la session')
    .addLabelComponents(
      selectLabel('Fréquence radio', FIELDS.radio, choices.radios, 'Sélectionne la fréquence radio', session.radio),
      selectLabel('Choix du véhicule', FIELDS.vehicle, choices.vehicles, 'Sélectionne le véhicule', preset?.value ?? VEHICLE_OTHER),
      new LabelBuilder()
        .setLabel('Plaque du véhicule (si « Autre »)')
        .setDescription('Uniquement si « Autre » est sélectionné : 8 caractères max (lettres, chiffres, espaces).')
        .setTextInputComponent(vehicleOtherInput(preset ? '' : session.vehicle, false)),
      selectLabel('Choix de la tenue', FIELDS.tenue, TENUES, 'Sélectionne la tenue', session.tenue),
    );
}

const mallettesLabel = (selected) =>
  selectLabel('Nombre de mallettes utilisées', FIELDS.mallettes, MALLETTE_CHOICES, 'Sélectionne le nombre', selected);

const photoLabel = (label, description, required) =>
  new LabelBuilder()
    .setLabel(label)
    .setDescription(description)
    .setFileUploadComponent(
      new FileUploadBuilder()
        .setCustomId(FIELDS.photo)
        .setFileTypes('image')
        .setMinValues(required ? 1 : 0)
        .setMaxValues(1)
        .setRequired(required),
    );

/** Modal « Nouvelle PDS » : mallettes + photo de l'emplacement de l'ATM. */
function buildPdsModal(session) {
  return new ModalBuilder()
    .setCustomId(`atm:ppdssub:${session._id}`)
    .setTitle('Nouvelle PDS ATM')
    .addLabelComponents(
      mallettesLabel(),
      photoLabel("Emplacement de l'ATM", 'Photo de l’emplacement du distributeur.', true),
    );
}

/** Listes d'agents du modal « Remplissage unique sans session » de /atm (25 employés par liste ; 2 listes + plaque + mallettes + photo = 5 champs). */
const STANDALONE_AGENT_FIELDS = ['pds_agents_1', 'pds_agents_2'];
/** Plaque du véhicule de la PDS sans session. */
const STANDALONE_PLATE_FIELD = 'pds_plaque';
/** Nom du véhicule, demandé si la plaque n'est pas dans la liste des véhicules. */
const STANDALONE_VEHICLE_NAME_FIELD = 'pds_vehicule';
/** Agents à choisir dans une PDS faite sans session, en plus de celui qui la poste (CO-ATM par défaut). */
const STANDALONE_MAX_AGENTS = 3;

/**
 * Modal « Remplissage unique sans session » de /atm (PDS sans session) : jusqu'à 3 agents parmi les employés (celui qui poste n'y
 * est pas : il est le CO-ATM par défaut ; 2 listes de 25), plaque du véhicule, mallettes, photo de l'ATM.
 * @param {{ label: string, value: string }[]} employees
 */
function buildStandalonePdsModal(employees) {
  const chunks = [];
  for (let i = 0; i < employees.length && chunks.length < STANDALONE_AGENT_FIELDS.length; i += 25) chunks.push(employees.slice(i, i + 25));
  const modal = new ModalBuilder().setCustomId('pdsatm:sub').setTitle('Nouvelle PDS ATM');
  chunks.forEach((chunk, i) => {
    const label = new LabelBuilder()
      .setLabel(chunks.length > 1 ? `Agents (${i + 1}/${chunks.length})` : 'Agents')
      .setStringSelectMenuComponent(
        new StringSelectMenuBuilder()
          .setCustomId(STANDALONE_AGENT_FIELDS[i])
          .setPlaceholder('Sélectionne les agents (Vide = toi seul)')
          .setRequired(false)
          .setMinValues(0)
          .setMaxValues(Math.min(STANDALONE_MAX_AGENTS, chunk.length))
          .addOptions(chunk),
      );
    if (i === 0) {
      label.setDescription(
        `Jusqu'à ${STANDALONE_MAX_AGENTS} agents${chunks.length > 1 ? ', dans une ou plusieurs listes' : ''} : tu es le CO-ATM.`,
      );
    }
    modal.addLabelComponents(label);
  });
  return modal.addLabelComponents(
    new LabelBuilder()
      .setLabel('Plaque du véhicule')
      .setDescription("Si elle n'est pas dans la liste des véhicules, le nom du véhicule te sera demandé.")
      .setTextInputComponent(
        new TextInputBuilder()
          .setCustomId(STANDALONE_PLATE_FIELD)
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('Ex. : 12ABC345')
          .setMaxLength(8),
      ),
    mallettesLabel(),
    photoLabel("Emplacement de l'ATM", 'Photo de l’emplacement du distributeur.', true),
  );
}

/** Nom du véhicule de la PDS sans session (plaque absente de la liste des véhicules). */
const buildStandaloneVehicleModal = (customId, plate) =>
  new ModalBuilder()
    .setCustomId(customId)
    .setTitle('Véhicule de la PDS')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Nom du véhicule')
        .setDescription(`Véhicule de la plaque ${plate}.`)
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(STANDALONE_VEHICLE_NAME_FIELD)
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('Ex. : Buffalo')
            .setMaxLength(40),
        ),
    );

/** Agents choisis dans le modal « Remplissage unique sans session » de /atm. */
const getStandaloneAgents = (interaction) => [
  ...new Set(STANDALONE_AGENT_FIELDS.flatMap((id) => interaction.fields.fields.get(id)?.values ?? [])),
];

/** Modal du bouton ✏️ d'une PDS : mallettes + nouvelle photo (facultative). */
function buildPdsEditModal(pds) {
  return new ModalBuilder()
    .setCustomId(`pds:editsub:${pds._id}`)
    .setTitle('Modifier la PDS ATM')
    .addLabelComponents(
      mallettesLabel(String(pds.mallettes)),
      photoLabel("Nouvelle photo de l'emplacement", 'Laisse vide pour garder la photo actuelle.', false),
    );
}

module.exports = {
  MALLETTE_CHOICES,
  buildCancelModal,
  buildDispatchModal,
  buildDriverModal,
  buildManualAgentsModal,
  getManualSelection,
  AGENT_FIELDS,
  buildAgentModal,
  getPickedAgents,
  buildSessionInfoModal,
  buildPdsModal,
  buildPdsEditModal,
  STANDALONE_MAX_AGENTS,
  STANDALONE_PLATE_FIELD,
  STANDALONE_VEHICLE_NAME_FIELD,
  buildStandalonePdsModal,
  buildStandaloneVehicleModal,
  getStandaloneAgents,
};
