// Rebuilds balance snapshots from the journal (backfill on deploy and drift repair); runs with admin rights in setup.

/** @param {import('mongodb').Db} db */
export async function rebuildSnapshots(db) {
  const journal = db.collection('journalentries');
  const snapshots = db.collection('balancesnapshots');
  const rows = await journal
    .aggregate([
      { $unwind: '$lines' },
      {
        $group: {
          _id: { merchantId: '$merchantId', account: '$lines.account' },
          debit: { $sum: { $cond: [{ $eq: ['$lines.side', 'debit'] }, '$lines.amount', 0] } },
          credit: { $sum: { $cond: [{ $eq: ['$lines.side', 'credit'] }, '$lines.amount', 0] } },
        },
      },
    ])
    .toArray();
  await snapshots.deleteMany({});
  // The rebuilt snapshots already include every journaled entry, so their pending deltas must not be applied again.
  await db
    .collection('balancedeltas')
    .updateMany({ folded: false }, { $set: { folded: true, foldedAt: new Date() } });
  if (rows.length > 0)
    await snapshots.insertMany(
      rows.map((r) => ({
        merchantId: r._id.merchantId,
        account: r._id.account,
        debit: r.debit,
        credit: r.credit,
      })),
    );
  await snapshots.createIndex({ merchantId: 1, account: 1 }, { unique: true });
  return rows.length;
}
