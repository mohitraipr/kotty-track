#!/usr/bin/env bash
# Exact per-table row counts for a schema; run against source and target and `diff` the outputs.
# usage: rowcounts.sh HOST PORT USER PASSWORD DB > counts.txt
set -euo pipefail
H=$1; P=$2; U=$3; PW=$4; DB=$5
TABLES=$(mysql -h"$H" -P"$P" -u"$U" -p"$PW" -N -e "SELECT table_name FROM information_schema.tables WHERE table_schema='$DB' AND table_type='BASE TABLE' ORDER BY 1")
for t in $TABLES; do
  n=$(mysql -h"$H" -P"$P" -u"$U" -p"$PW" -N -e "SELECT COUNT(*) FROM \`$DB\`.\`$t\`")
  printf '%s\t%s\n' "$t" "$n"
done
