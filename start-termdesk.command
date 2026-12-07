#!/bin/zsh
cd "${0:A:h}" || exit 1
if [[ ! -d node_modules ]]; then npm ci || exit 1; fi
if [[ ! -f node_modules/electron/path.txt ]]; then node node_modules/electron/install.js || exit 1; fi
unset ELECTRON_RUN_AS_NODE
npm run dev
