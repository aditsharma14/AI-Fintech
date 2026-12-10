// Shared Mongo error predicates (one copy instead of one per module).

/** True for a MongoDB duplicate-key violation (E11000). @param {unknown} err @returns {boolean} */
export const isDuplicateKey = (err) => err instanceof Error && 'code' in err && err.code === 11000;
