#!/usr/bin/env bash
# One-time setup on a fresh Ubuntu 24.04 arm64 EC2. Run as ubuntu: bash bootstrap.sh
set -euo pipefail
sudo apt-get update -y
sudo apt-get install -y ca-certificates curl git unzip
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip" -o /tmp/awscli.zip
(cd /tmp && unzip -oq awscli.zip && sudo ./aws/install --update)
sudo mkdir -p /opt/kotty/data/{mysql,uploads,logs,caddy} /opt/kotty/dumps
sudo chown -R ubuntu:ubuntu /opt/kotty
[ -d /opt/kotty/.git ] || git clone https://github.com/mohitraipr/kotty-track.git /opt/kotty
echo "Now: cp /opt/kotty/deploy/.env.example /opt/kotty/deploy/.env && chmod 600 .env && fill it; then cd /opt/kotty/deploy && docker compose up -d --build"
