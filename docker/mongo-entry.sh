#!/bin/sh
# Starts mongod as a keyfile-authenticated single-node replica set (transactions + roles need both).
set -e
# base64 of random bytes via coreutils: the mongo image is not guaranteed to ship the openssl binary.
head -c 48 /dev/urandom | base64 > /data/keyfile
chmod 400 /data/keyfile
chown mongodb:mongodb /data/keyfile
exec docker-entrypoint.sh mongod --replSet rs0 --keyFile /data/keyfile --bind_ip_all
