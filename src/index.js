const create_inspector = require('./create_inspector');
const normalize_labels = require('./normalize_labels');
const { with_labels, current_labels } = require('./label_context');

module.exports = { create_inspector, with_labels, current_labels, normalize_labels };
