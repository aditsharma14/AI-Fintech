// AppError and helpers: the only way services and routes signal failures (rule 9).

export class AppError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code stable machine-readable code
   * @param {string} message human-readable message
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

/** @param {string} message @param {string} [code] */
export const badRequest = (message, code = 'BAD_REQUEST') => new AppError(400, code, message);
/** @param {string} [message] */
export const unauthorized = (message = 'Authentication required') =>
  new AppError(401, 'UNAUTHORIZED', message);
/** @param {string} [message] */
export const forbidden = (message = 'Forbidden') => new AppError(403, 'FORBIDDEN', message);
/** @param {string} [message] */
export const notFound = (message = 'Not found') => new AppError(404, 'NOT_FOUND', message);
/** @param {string} message @param {string} [code] */
export const conflict = (message, code = 'CONFLICT') => new AppError(409, code, message);
/** @param {string} message @param {string} [code] */
export const unprocessable = (message, code = 'UNPROCESSABLE') => new AppError(422, code, message);
