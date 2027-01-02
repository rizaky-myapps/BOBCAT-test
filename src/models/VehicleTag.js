const { Schema, model } = require('mongoose');

/** Tags des véhicules (gérés via /gestion → Tags des véhicules) : missions pour lesquelles leurs véhicules sont utiles. */
const vehicleTagSchema = new Schema(
  {
    guildId: { type: String, required: true },
    name: { type: String, required: true },
    /** Nom en minuscules : deux tags ne peuvent pas avoir le même nom. */
    nameKey: { type: String, required: true },
    /** Missions (ex : « atm » : véhicules proposés dans /atm). */
    missions: [{ type: String }],
  },
  { timestamps: true },
);

vehicleTagSchema.index({ guildId: 1, nameKey: 1 }, { unique: true });

module.exports = model('Vehicule-Tags', vehicleTagSchema, 'Vehicule-Tags');
