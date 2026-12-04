#!/bin/sh
set -eu

REPO_DIR="${AUTOCERTO_SKILL_REPO:-$HOME/autocerto-api-anything-skill}"
SKILL_DIR="$REPO_DIR/skills/autocerto-api"
SITE_SPEC="$HOME/.api-anything/sites/autocerto.json"
REPO_SPEC="$SKILL_DIR/resources/autocerto.json"
MSG="${1:-chore: sync autocerto-api skill}"

if [ ! -d "$REPO_DIR/.git" ]; then
  printf 'Repositorio nao encontrado em %s\n' "$REPO_DIR" >&2
  exit 1
fi

# Garante que edicoes diretas em ~/.api-anything/sites/autocerto.json (quando nao for symlink) voltem para o repo
if [ -f "$SITE_SPEC" ] && [ ! -L "$SITE_SPEC" ]; then
  if ! cmp -s "$SITE_SPEC" "$REPO_SPEC"; then
    cp "$SITE_SPEC" "$REPO_SPEC"
  fi
fi

# Garante symlinks locais apontando para o repositorio
mkdir -p "$HOME/.agents/skills" "$HOME/.gemini/config/skills" "$HOME/.api-anything/sites"
for link_target in "$HOME/.agents/skills/autocerto-api" "$HOME/.gemini/config/skills/autocerto-api"; do
  if [ -e "$link_target" ] && [ ! -L "$link_target" ]; then
    rm -rf "$link_target"
  fi
  if [ ! -L "$link_target" ]; then
    ln -s "$SKILL_DIR" "$link_target"
  fi
done
ln -sfn "$REPO_SPEC" "$SITE_SPEC"

# Validacao rapida antes de enviar
if command -v node >/dev/null 2>&1; then
  OPENSSL_CONF="${OPENSSL_CONF:-${PREFIX:-/data/user/0/id.vern.agydouglas/files/usr}/etc/tls/openssl.cnf}"
  export OPENSSL_CONF
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$REPO_SPEC"
  for f in "$SKILL_DIR"/scripts/*.mjs; do
    node --check "$f"
  done
fi

cd "$REPO_DIR"
git pull --rebase --autostash origin main

if [ -n "$(git status --porcelain)" ]; then
  # Adicionar somente os caminhos do projeto, nunca tudo com `git add -A`:
  # um arquivo sensivel fora desses caminhos nao pode ir junto sem querer.
  for p in skills README.md LICENSE .gitignore CHANGELOG.md .github; do
    if [ -e "$p" ]; then
      git add -A -- "$p"
    fi
  done
  if git diff --cached --quiet; then
    printf 'Nada para sincronizar nos caminhos da skill.\n'
    exit 0
  fi
  git commit -m "$MSG"
  git push origin main
  printf 'Sincronizado e enviado para o GitHub (%s).\n' "$(git rev-parse --short HEAD)"
else
  printf 'Ja atualizado com o GitHub (%s).\n' "$(git rev-parse --short HEAD)"
fi
