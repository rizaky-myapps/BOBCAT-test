const { Schema, model } = require('mongoose');

/** Véhicules de l'entreprise (gérés via /gestion → Véhicules). */
const vehicleSchema = new Schema(
  {
    guildId: { type: String, required: true },
    /** Nom du véhicule (type), ex : « Buffalo ». Les véhicules sont regroupés par nom. */
    name: { type: String, required: true },
    /** Plaque d'immatriculation (majuscules, espaces simples). */
    plate: { type: String, required: true },
    /** Kilométrage du prochain entretien. */
    nextServiceKm: { type: Number, required: true },
    /** Tags du véhicule (Vehicule-Tags) : ses missions indiquent où il est proposé. */
    tags: [{ type: Schema.Types.ObjectId }],
    /** Ancien tag unique (« atm ») : converti au démarrage en tag « ATM » (mission Session ATM), puis vidé. */
    tag: { type: String, default: null },
  },
  { timestamps: true },
);

vehicleSchema.index({ guildId: 1, plate: 1 }, { unique: true });

module.exports = model('Vehicule-List', vehicleSchema, 'Vehicule-List');
