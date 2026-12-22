#!/usr/bin/env bash
#
# Backup online do estado persistido do baileys-api (fase P3-2C).
#
# - Usa o `.backup` do better-sqlite3 (backup ONLINE consistente, sem parar o
#   serviço nem copiar `-wal`/`-shm` "crus").
# - Copia os JSONs de configuração sensível (webhooks/settings/labels).
# - Aplica permissão `600` em todos os artefatos gerados.
# - Rotação configurável: mantém as N cópias mais recentes (padrão 7).
#
# Uso:
#   scripts/backup.sh
#   BACKUP_DIR=/backups RETENTION=14 scripts/backup.sh
#
# Variáveis de ambiente:
#   BACKUP_DIR  destino base dos backups (padrão: ./backups)
#   RETENTION   número de backups a manter (padrão: 7; 0 = sem rotação)
#   BASE_DIR    diretório do projeto/estado (padrão: raiz do repositório)
#
# NUNCA versionar/usar dentro do repositório sem necessidade: contém segredos.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE_DIR="${BASE_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
BACKUP_DIR="${BACKUP_DIR:-$BASE_DIR/backups}"
RETENTION="${RETENTION:-7}"

STAMP="$(date +%Y%m%d-%H%M%S)"
TARGET="$BACKUP_DIR/baileys-$STAMP"

log() { printf '%s\n' "[backup] $*"; }
die() { printf '%s\n' "[backup] ERRO: $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "node não encontrado no PATH."

mkdir -p "$TARGET"
chmod 700 "$BACKUP_DIR" "$TARGET"

backup_sqlite() {
    local src="$1"
    local dest="$2"
    node - "$src" "$dest" <<'NODE'
'use strict';
const Database = require('better-sqlite3');
const [src, dest] = process.argv.slice(2);
const db = new Database(src, { readonly: true });
db.backup(dest)
    .then(() => { db.close(); process.exit(0); })
    .catch((err) => { try { db.close(); } catch (_) {} console.error(err.message); process.exit(1); });
NODE
}

# 1. Bancos SQLite (backup online via `.backup`).
shopt -s nullglob
dbs=("$BASE_DIR"/*.db)
shopt -u nullglob
if [ ${#dbs[@]} -eq 0 ]; then
    log "nenhum arquivo .db encontrado em $BASE_DIR"
fi
for db in "${dbs[@]}"; do
    name="$(basename "$db")"
    backup_sqlite "$db" "$TARGET/$name"
    chmod 600 "$TARGET/$name"
    log "sqlite ok: $name"
done

# 2. JSONs de configuração sensível (se existirem).
for pattern in webhooks.json session_settings.json labels_*.json label_assocs_*.json; do
    shopt -s nullglob
    files=("$BASE_DIR"/$pattern)
    shopt -u nullglob
    for f in "${files[@]}"; do
        cp -p "$f" "$TARGET/$(basename "$f")"
        chmod 600 "$TARGET/$(basename "$f")"
        log "config ok: $(basename "$f")"
    done
done

chmod 600 "$TARGET"/* 2>/dev/null || true

# 3. Rotação: mantém os RETENTION diretórios mais recentes.
if [ "$RETENTION" -gt 0 ] 2>/dev/null; then
    mapfile -t old < <(ls -1dt "$BACKUP_DIR"/baileys-* 2>/dev/null | tail -n +$((RETENTION + 1)))
    if [ ${#old[@]} -gt 0 ]; then
        for dir in "${old[@]}"; do
            rm -rf -- "$dir"
            log "rotação removida: $(basename "$dir")"
        done
    fi
fi

log "concluído: $TARGET"
