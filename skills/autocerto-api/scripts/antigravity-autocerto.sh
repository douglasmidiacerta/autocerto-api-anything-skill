#!/usr/bin/env bash
set -euo pipefail

scripts_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
if [[ -z "${AUTOCERTO_REPO_DIR:-}" ]]; then
  installed_lead_store="${AUTOCERTO_INSTALLED_LEAD_STORE:-$HOME/.agents/skills/autocerto-api/scripts/lead-store.mjs}"
  AUTOCERTO_REPO_DIR=$(AUTOCERTO_INSTALLED_LEAD_STORE="$installed_lead_store" node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const source = pathToFileURL(process.env.AUTOCERTO_INSTALLED_LEAD_STORE);
    const { STORE_DIR, REPO_DIR } = await import(source.href);
    const dir = STORE_DIR || REPO_DIR;
    if (!dir) throw new Error("Diretório de dados da skill indisponível");
    process.stdout.write(dir);
  ')
  export AUTOCERTO_REPO_DIR
fi

case "${1:-}" in
  reply|sync) exec node "$scripts_dir/lead-store.mjs" "$@" ;;
  *)
    export WATCH_INTERVAL_MS="${WATCH_INTERVAL_MS:-60000}"
    exec node "$scripts_dir/watch-autocerto.mjs" "$@"
    ;;
esac
