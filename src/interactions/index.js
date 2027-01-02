const { commands } = require('../commands');
const { handleSessionMenuSelect, showPreview } = require('../atm/sessionMenu');
const preview = require('./atmPreview');
const panel = require('./atmPanel');
const {
  handlePdsDeleteButton,
  handlePdsDeleteCancel,
  handlePdsEditButton,
  handlePdsEditModal,
  handleStandalonePdsModal,
  handleStandaloneVehicleButton,
  handleStandaloneVehicleModal,
} = require('./pds');
const { handleAvailableButton, handleManageButton } = require('./atmSession');
const { handleSupervisorAccept, handleSupervisorRefuse } = require('./supervisor');
const patrol = require('./patrouille');
const gestion = require('./gestion');
const { ephemeralText } = require('../utils/v2');
const { logInteraction } = require('../utils/logger');
const EMOJI = require('../emoji');

/**
 * Routage des composants / modals par préfixe de custom_id ("<namespace>:<action>:<arguments...>").
 */
const componentHandlers = {
  // /atm : « Poster une session ATM » / « Remplir un ATM uniquement »
  'satm:menu': handleSessionMenuSelect,
  // Aperçu de la session (« Poster une session ATM »)
  'atm:info': preview.handleInfoButton,
  'atm:infosub': preview.handleInfoModal,
  'atm:date': preview.handleDateButton,
  'atm:pickday': preview.handleDayPick,
  'atm:pickhour': preview.handleHourPick,
  'atm:pickmin': preview.handleMinutePick,
  'atm:pickback': preview.handlePickBack,
  'atm:sup': preview.handleSupervisorButton,
  'atm:supsub': preview.handleSupervisorModal,
  'atm:manual': preview.handleManualButton,
  'atm:manualsub': preview.handleManualModal,
  'atm:mdriver': preview.handleManualDriverButton,
  'atm:mdriversub': preview.handleManualDriverModal,
  'atm:ping': preview.handlePingButton,
  'atm:send': preview.handleSendButton,
  'atm:sendok': preview.handleSendConfirm,
  'atm:force': showPreview,
  // Message public de la session
  'atm:dispo': handleAvailableButton,
  'atm:manage': handleManageButton,
  // Panneau ⚙️ (CO-ATM de la session, son superviseur et direction)
  'atm:pcancel': panel.handleCancelButton,
  'atm:pcancelok': panel.handleCancelConfirm,
  'atm:pcancelsub': panel.handleCancelModal,
  'atm:pback': panel.handleBack,
  'atm:pdispatch': panel.handleDispatchButton,
  'atm:pdispatchsub': panel.handleDispatchModal,
  'atm:prepl': panel.handleReplaceAgentButton,
  'atm:preplsub': panel.handleReplaceAgentModal,
  'atm:pretire': panel.handleRemoveAgentButton,
  'atm:pretiresub': panel.handleRemoveAgentModal,
  'atm:padd': panel.handleAddAgentButton,
  'atm:paddsub': panel.handleAddAgentModal,
  'atm:proles': panel.handleRolesButton,
  'atm:prolessub': panel.handleRolesModal,
  'atm:ppdslist': panel.handlePdsListButton,
  'atm:pdriver': panel.handleDriverButton,
  'atm:pdriversub': panel.handleDriverModal,
  'atm:pinfo': panel.handleInfoButton,
  'atm:pinfosub': panel.handleInfoModal,
  'atm:pstart': panel.handleStartButton,
  'atm:pstartok': panel.handleStartConfirm,
  'atm:ppds': panel.handlePdsButton,
  'atm:ppdssub': panel.handlePdsModal,
  'atm:pfinish': panel.handleFinishButton,
  'atm:pfinishok': panel.handleFinishConfirm,
  // Question « session maintenue ? » (salon CO-ATM)
  'atm:keep': panel.handleKeepButton,
  // PDS ATM
  'pds:edit': handlePdsEditButton,
  'pds:editsub': handlePdsEditModal,
  'pds:del': handlePdsDeleteButton,
  'pds:delno': handlePdsDeleteCancel,
  // Remplissage unique sans session (PDS sans session)
  'pdsatm:sub': handleStandalonePdsModal,
  'pdsatm:veh': handleStandaloneVehicleButton,
  'pdsatm:vehsub': handleStandaloneVehicleModal,
  // /experience-atm (temporaire)
  'exp:save': require('../commands/experienceAtm').handleExperienceModal,
  // Demande de supervision (salon CO-ATM)
  'sup:accept': handleSupervisorAccept,
  'sup:refuse': handleSupervisorRefuse,
  // /patrouille
  'patrouille:sub': patrol.handlePatrolModal,
  'patrouille:pick': patrol.handlePickAgent,
  // Message de la patrouille (salon PDS patrouille)
  'patrouille:add': patrol.handleAddPlaceButton,
  'patrouille:addsub': patrol.handleAddPlaceModal,
  'patrouille:edit': patrol.handleEditPlaceButton,
  'patrouille:editsub': patrol.handleEditPlaceModal,
  'patrouille:leave': patrol.handleLeavePlaceButton,
  'patrouille:leavesub': patrol.handleLeavePlaceModal,
  'patrouille:reason': patrol.handleReasonButton,
  'patrouille:reasonsub': patrol.handleReasonModal,
  'patrouille:fix': patrol.handleFixButton,
  'patrouille:fixpick': patrol.handleFixPick,
  'patrouille:fixsub': patrol.handleFixModal,
  'patrouille:fixreason': patrol.handleFixReasonButton,
  'patrouille:fixreasonsub': patrol.handleFixReasonModal,
  'patrouille:cancel': patrol.handleCancelButton,
  'patrouille:cancelyes': patrol.handleCancelConfirm,
  'patrouille:cancelno': patrol.handleCancelAbort,
  'patrouille:end': patrol.handleEndButton,
  'patrouille:endyes': patrol.handleEndConfirm,
  'patrouille:endno': patrol.handleEndAbort,
  'patrouille:grant': patrol.handleGrantConfirm,
  'patrouille:grantno': patrol.handleGrantAbort,
  'patrouille:details': patrol.handleDetailsButton,
  'patrouille:alive': patrol.handleAliveButton,
  'patrouille:dead': patrol.handleDeadButton,
  'patrouille:deadyes': patrol.handleDeadConfirm,
  'patrouille:deadno': patrol.handleDeadAbort,
  // /gestion
  'ges:menu': gestion.handleGestionMenu,
  'gsup:add': gestion.handleSupervisorAddButton,
  'gsup:addsub': gestion.handleSupervisorAddModal,
  'gsup:del': gestion.handleSupervisorDeleteButton,
  'gsup:delsub': gestion.handleSupervisorDeleteModal,
  'veh:page': gestion.handleVehiclePage,
  'veh:add': gestion.handleVehicleAddButton,
  'veh:addsub': gestion.handleVehicleAddModal,
  'veh:edit': gestion.handleVehicleEditButton,
  'veh:editsub': gestion.handleVehicleEditModal,
  'veh:del': gestion.handleVehicleDeleteButton,
  'veh:delsub': gestion.handleVehicleDeleteModal,
  'vtag:add': gestion.handleTagAddButton,
  'vtag:addsub': gestion.handleTagAddModal,
  'vtag:edit': gestion.handleTagEditSelect,
  'vtag:editsub': gestion.handleTagEditModal,
  'vtag:del': gestion.handleTagDeleteButton,
  'vtag:delsub': gestion.handleTagDeleteModal,
  'lieu:add': gestion.handlePlaceAddButton,
  'lieu:addsub': gestion.handlePlaceAddModal,
  'lieu:pen': gestion.handlePlacePen,
  'lieu:pick': gestion.handlePlacePick,
  'lieu:editsub': gestion.handlePlaceEditModal,
  'lieu:pdel': gestion.handlePlacePenDelete,
  'lieu:pdelsub': gestion.handlePlacePenDeleteModal,
  'sep:add': gestion.handleSeparatorAddButton,
  'sep:addsub': gestion.handleSeparatorAddModal,
  'sep:del': gestion.handleSeparatorDeleteButton,
  'sep:delsub': gestion.handleSeparatorDeleteModal,
  'gbot:status': gestion.handleBotStatusSelect,
  'gbot:custom': gestion.handleBotCustomStatusButton,
  'gbot:customsub': gestion.handleBotCustomStatusModal,
  'gbot:activity': gestion.handleBotActivityButton,
  'gbot:activitysub': gestion.handleBotActivityModal,
  'sep:test': gestion.handleSeparatorTestButton,
  'sep:testdel': gestion.handleSeparatorTestDeleteButton,
  'sep:text': gestion.handleSeparatorTextButton,
  'sep:textsub': gestion.handleSeparatorTextModal,
};

const commandMap = new Map(commands.map((command) => [command.data.name, command]));

async function routeInteraction(interaction) {
  if (interaction.isChatInputCommand() || interaction.isMessageContextMenuCommand()) {
    const command = commandMap.get(interaction.commandName);
    return command?.execute(interaction);
  }

  if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
    const [namespace, action, ...args] = interaction.customId.split(':');
    const handler = componentHandlers[`${namespace}:${action}`];
    return handler?.(interaction, args);
  }
}

/** @param {import('discord.js').Interaction} interaction */
async function handleInteraction(interaction) {
  try {
    logInteraction(interaction);
    await routeInteraction(interaction);
  } catch (error) {
    console.error(`[Interaction] Erreur (${interaction.customId ?? interaction.commandName}) :`, error);
    if (!interaction.isRepliable()) return;

    const payload = ephemeralText(`${EMOJI.ERREUR} Une erreur est survenue, réessaie plus tard.`);
    const reply = interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload);
    await reply.catch(() => null);
  }
}

module.exports = { handleInteraction };
