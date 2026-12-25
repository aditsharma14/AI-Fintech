// Evidence packs (A4): build the merchant-scoped bundle, let the AI draft cited claims, keep only what is grounded, let a human edit,
// export once.
import { EvidencePack } from '../models/evidencePack.js';
import { AppError, notFound } from '../lib/errors.js';
import { buildBundle, bundleIds } from './investigationService.js';

/** @param {import('../lib/aiClient.js').AiClient} aiClient @param {string} merchantId @param {string} paymentId @param {string} reason */
export async function draft(aiClient, merchantId, paymentId, reason) {
  const bundle = await buildBundle(merchantId, 'payment', paymentId);
  const out = await aiClient.evidencePack?.(bundle, reason, bundleIds(bundle));
  if (!out)
    throw new AppError(
      503,
      'EVIDENCE_UNAVAILABLE',
      'The evidence assistant is unavailable right now',
    );
  return EvidencePack.create({
    merchantId,
    paymentId: bundle.payment.id,
    reason,
    claims: out.claims,
    facts: out.facts,
    dropped: out.dropped,
  });
}

/** @param {string} merchantId @param {string} id */
export async function get(merchantId, id) {
  const doc = await EvidencePack.findOne({ _id: id, merchantId }).catch(() => null);
  if (!doc) throw notFound('Evidence pack not found');
  return doc;
}

/**
 * Replaces the claims with the operator's version; every claim must cite facts that belong to this pack.
 * @param {string} merchantId
 * @param {string} id
 * @param {{ text: string, cites: string[] }[]} claims
 */
export async function edit(merchantId, id, claims) {
  const doc = await get(merchantId, id);
  if (doc.status !== 'draft')
    throw new AppError(409, 'PACK_EXPORTED', 'An exported pack can no longer be edited');
  const known = new Set(doc.facts.map((f) => f.id));
  for (const c of claims)
    if (c.cites.length === 0 || !c.cites.every((i) => known.has(i)))
      throw new AppError(400, 'UNGROUNDED_CLAIM', 'Every claim must cite facts of this pack');
  doc.set('claims', claims);
  doc.edited = true;
  await doc.save();
  return doc;
}

/**
 * Freezes the pack and renders it as markdown, citations resolved to the facts they point at.
 * @param {string} merchantId
 * @param {string} id
 */
export async function exportPack(merchantId, id) {
  const doc = await get(merchantId, id);
  if (doc.claims.length === 0)
    throw new AppError(
      400,
      'EMPTY_PACK',
      'There is nothing to export: add at least one cited claim',
    );
  if (doc.status === 'draft') {
    doc.status = 'exported';
    doc.exportedAt = new Date();
    await doc.save();
  }
  const byId = new Map(doc.facts.map((f) => [f.id, f.text]));
  const cited = [...new Set(doc.claims.flatMap((c) => c.cites))];
  const markdown = [
    `# Chargeback evidence: payment ${doc.paymentId}`,
    `Dispute reason: ${doc.reason}`,
    '',
    '## Claims',
    ...doc.claims.map((c, i) => `${i + 1}. ${c.text} [${c.cites.join(', ')}]`),
    '',
    '## Evidence referenced',
    ...cited.map((i) => `- [${i}] ${byId.get(i)}`),
    '',
  ].join('\n');
  return { doc, markdown };
}
