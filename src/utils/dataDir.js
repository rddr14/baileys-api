'use strict';

const path = require('path');

const DEFAULT_DATA_DIR = path.resolve(__dirname, '..', '..');

function getDataDir() {
    const configured = process.env.BAILEYS_DATA_DIR;
    return configured && configured.trim()
        ? path.resolve(configured.trim())
        : DEFAULT_DATA_DIR;
}

module.exports = { getDataDir };
