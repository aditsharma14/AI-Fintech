#!/bin/sh
# Mongo healthcheck: initiates the replica set on first run, then succeeds only once this node is PRIMARY.
mongosh --quiet -u root -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --eval "
let state = 0;
try { state = rs.status().myState; } catch (e) { rs.initiate({_id: 'rs0', members: [{_id: 0, host: 'mongo:27017'}]}); }
quit(state === 1 ? 0 : 1);
"
