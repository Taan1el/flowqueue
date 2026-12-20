import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { HttpError } from '../lib/errors.js';

/** Largest JSON body any route accepts: a job payload of a few hundred KB is already far beyond real use. */
export const JSON_BODY_LIMIT = '256kb';

const JSON_TYPES = ['application/json', 'application/*+json'];

/** 415 when a request carries a body that is not JSON. Requests without a body pass. */
export const requireJsonBody: RequestHandler = (req: Request, _res: Response, next: NextFunction) => {
  const length = req.headers['content-length'];
  const hasBody = req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
  if (hasBody && !req.is(JSON_TYPES)) {
    return next(new HttpError(415, 'Send the request body as JSON with Content-Type: application/json'));
  }
  next();
};

export const parseJson: RequestHandler = express.json({ limit: JSON_BODY_LIMIT, type: JSON_TYPES });
