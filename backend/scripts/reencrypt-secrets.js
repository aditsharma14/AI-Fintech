// Operator tool for a key rotation: rewrites stored webhook signing secrets under SECRETS_ENCRYPTION_KEY (old key in _PREVIOUS).
import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { configureSecrets } from '../src/lib/secretBox.js';
import { reencryptEndpointSecrets } from '../src/repositories/webhookEndpointRepo.js';

const config = loadConfig();
configureSecrets(config);
await mongoose.connect(config.MONGO_URL);
try {
  const { updated } = await reencryptEndpointSecrets();
  console.log(`re-encrypted ${updated} endpoint(s)`);
} finally {
  await mongoose.disconnect();
}
