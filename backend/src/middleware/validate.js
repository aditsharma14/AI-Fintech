// Zod validation middleware; stores parsed (and stripped) input where routes can read it.
import { badRequest } from '../lib/errors.js';
import { setValidated } from '../lib/requestContext.js';
import { isStrictObject, shapeKeys, tag } from '../lib/policy.js';

/**
 * @param {'body'|'query'|'params'} part
 * @param {import('zod').ZodTypeAny} schema
 * @returns {import('express').RequestHandler}
 */
export function validate(part, schema) {
  const handler = (
    /** @type {import('express').Request} */ req,
    /** @type {import('express').Response} */ _res,
    /** @type {import('express').NextFunction} */ next,
  ) => {
    const result = schema.safeParse(req[part]);
    if (!result.success) {
      const msg = result.error.issues
        .map((i) => `${i.path.join('.') || part}: ${i.message}`)
        .join('; ');
      return next(badRequest(msg, 'VALIDATION_ERROR'));
    }
    setValidated(req, part, result.data);
    next();
  };
  return tag(handler, {
    kind: 'validate',
    part,
    strict: isStrictObject(schema),
    keys: shapeKeys(schema),
  });
}
