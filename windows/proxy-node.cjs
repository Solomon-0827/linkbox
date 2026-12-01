'use strict';

// These optional scalar fields are rejected by Mihomo's inline provider decoder
// when a subscription emits explicit YAML null instead of omitting the field.
function normalizeNode(node) {
 const normalized = {...node};
 for (const key of ['up', 'down', 'sni']) {
  if (normalized[key] === null) delete normalized[key];
 }
 return normalized;
}

module.exports = {normalizeNode};
