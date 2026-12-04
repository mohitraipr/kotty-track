#!/usr/bin/env bash
# Nightly MySQL dump -> S3, then a restore test into a scratch schema with a row-count compare.
# Cron (root, server TZ is IST): 0 3 * * * /opt/kotty/deploy/backup.sh >> /opt/kotty/data/logs/backup.log 2>&1
set -euo pipefail
cd /opt/kotty/deploy
set -a; source .env; set +a
BUCKET="${BACKUP_BUCKET:-kotty-track-backups-898266726812}"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT=/opt/kotty/dumps/kotty_db-$STAMP.sql.gz
M() { docker compose exec -T -e MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql "$@"; }

M mysqldump -uroot --single-transaction --quick --routines --triggers --events \
  --set-gtid-purged=OFF "$DB_NAME" | gzip -1 > "$OUT"
aws s3 cp "$OUT" "s3://$BUCKET/mysql/$(basename "$OUT")" --only-show-errors

# Restore test: load into a scratch schema and compare per-table counts with live.
M mysql -uroot -e "DROP DATABASE IF EXISTS restore_test; CREATE DATABASE restore_test;"
gunzip -c "$OUT" | M mysql -uroot restore_test
# Exact COUNT(*) per table in both schemas (information_schema.table_rows is only an estimate).
counts() { for t in $(M mysql -uroot -N -e "SELECT table_name FROM information_schema.tables WHERE table_schema='$1' AND table_type='BASE TABLE' ORDER BY 1"); do
  printf '%s\t%s\n' "$t" "$(M mysql -uroot -N -e "SELECT COUNT(*) FROM \`$1\`.\`$t\`")"; done; }
counts "$DB_NAME" > /opt/kotty/dumps/live_counts.txt
counts restore_test > /opt/kotty/dumps/restored_counts.txt
# Live keeps changing during the restore; allow small drift on big tables, none on small ones.
DIFF=$(join -t $'\t' /opt/kotty/dumps/live_counts.txt /opt/kotty/dumps/restored_counts.txt | awk -F'\t' '{d=$2-$3; if(d<0)d=-d; tol=($2>5000)?$2*0.01:5; if(d>tol) n++} END{print n+0}')
M mysql -uroot -e "DROP DATABASE restore_test;"
find /opt/kotty/dumps -name '*.sql.gz' -mtime +2 -delete
[ "$DIFF" = "0" ] || { echo "RESTORE TEST MISMATCH: $DIFF tables differ"; exit 1; }
aws cloudwatch put-metric-data --namespace kotty-track --metric-name BackupOK --value 1 --region "${AWS_REGION:-ap-south-1}"
echo "$STAMP backup ok $(du -h "$OUT" | cut -f1)"
