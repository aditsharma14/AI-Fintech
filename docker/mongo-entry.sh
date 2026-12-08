#!/bin/sh
# Starts mongod as a keyfile-authenticated single-node replica set (transactions + roles need both).
set -e
openssl rand -base64 48 > /data/keyfile
chmod 400 /data/keyfile
chown mongodb:mongodb /data/keyfile
exec docker-entrypoint.sh mongod --replSet rs0 --keyFile /data/keyfile --bind_ip_all
