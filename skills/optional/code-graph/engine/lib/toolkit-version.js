'use strict';
// Versions recorded in the manifest: the code-graph skill's own version and the toolkit version, both from skills/manifest.yaml.
const fs = require('node:fs');
const path = require('node:path');

function read() {
  try {
    const text = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'manifest.yaml'), 'utf8');
    const toolkit = /^version:\s*"?([\w.-]+)"?/m.exec(text);
    const block = /^  - name: code-graph\n([\s\S]*?)(?=^  - name: |(?![\s\S]))/m.exec(text);
    const skill = block && /^    version:\s*"?([\w.-]+)"?/m.exec(block[1]);
    return { toolkitVersion: toolkit ? toolkit[1] : null, skillVersion: skill ? skill[1] : null };
  } catch { return { toolkitVersion: null, skillVersion: null }; }
}

module.exports = read();
