#!/usr/bin/env bash
# Nightly MySQL dump -> S3, then a restore test into a scratch schema with a row-count compare.
# Cron (root): 30 21 * * * /opt/kotty/deploy/backup.sh >> /opt/kotty/data/logs/backup.log 2>&1   (03:00 IST)
set -euo pipefail
cd /opt/kotty/deploy
set -a; source .env; set +a
BUCKET="${BACKUP_BUCKET:-kotty-track-backups-898266726812}"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT=/opt/kotty/dumps/kotty_db-$STAMP.sql.gz
M() { docker compose exec -T mysql "$@"; }

M mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --quick --routines --triggers --events \
  --set-gtid-purged=OFF "$DB_NAME" | gzip -1 > "$OUT"
aws s3 cp "$OUT" "s3://$BUCKET/mysql/$(basename "$OUT")" --only-show-errors

# Restore test: load into a scratch schema and compare per-table counts with live.
M mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "DROP DATABASE IF EXISTS restore_test; CREATE DATABASE restore_test;"
gunzip -c "$OUT" | M mysql -uroot -p"$MYSQL_ROOT_PASSWORD" restore_test
DIFF=$(M mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "
  SELECT COUNT(*) FROM (
    SELECT table_name, table_rows FROM information_schema.tables WHERE table_schema='$DB_NAME'
  ) a JOIN (
    SELECT table_name, table_rows FROM information_schema.tables WHERE table_schema='restore_test'
  ) b USING (table_name) WHERE ABS(a.table_rows-b.table_rows) > GREATEST(50, a.table_rows*0.02);")
M mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "DROP DATABASE restore_test;"
find /opt/kotty/dumps -name '*.sql.gz' -mtime +2 -delete
[ "$DIFF" = "0" ] || { echo "RESTORE TEST MISMATCH: $DIFF tables differ"; exit 1; }
aws cloudwatch put-metric-data --namespace kotty-track --metric-name BackupOK --value 1 --region "${AWS_REGION:-ap-south-1}"
echo "$STAMP backup ok $(du -h "$OUT" | cut -f1)"
