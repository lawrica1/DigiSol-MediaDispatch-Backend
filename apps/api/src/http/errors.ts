import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError, isAppError } from '@md/core';
import type { Logger } from '../logger.js';

/** Plain-language messages (EN/FR) for every error code. The web app shows these; details never leak. */
export const ERROR_MESSAGES: Record<string, { en: string; fr: string }> = {
  validation_failed: { en: 'Some fields need your attention.', fr: 'Certains champs doivent être corrigés.' },
  unauthenticated: { en: 'Please sign in again.', fr: 'Veuillez vous reconnecter.' },
  mfa_required: {
    en: 'Enter the code from your authenticator app to continue.',
    fr: 'Saisissez le code de votre application d’authentification pour continuer.',
  },
  forbidden: {
    en: 'You do not have permission to do this. Ask a workspace admin.',
    fr: 'Vous n’avez pas l’autorisation. Demandez à un administrateur de l’espace.',
  },
  not_found: {
    en: 'We could not find that item. It may have been deleted.',
    fr: 'Élément introuvable. Il a peut-être été supprimé.',
  },
  conflict: {
    en: 'This was changed by someone else or already exists. Refresh and try again.',
    fr: 'Modifié par quelqu’un d’autre ou déjà existant. Actualisez et réessayez.',
  },
  rate_limited: {
    en: 'Too many attempts. Wait a moment and try again.',
    fr: 'Trop de tentatives. Patientez un instant puis réessayez.',
  },
  account_locked: {
    en: 'Too many failed sign-ins. Your account is locked for 15 minutes, or reset your password now.',
    fr: 'Trop d’échecs de connexion. Compte bloqué 15 minutes, ou réinitialisez votre mot de passe.',
  },
  bot_check_failed: {
    en: 'Please complete the security check and try again.',
    fr: 'Veuillez compléter la vérification de sécurité et réessayer.',
  },
  csrf_failed: {
    en: 'Your page is out of date. Refresh it and try again.',
    fr: 'Votre page n’est plus à jour. Actualisez-la puis réessayez.',
  },
  payload_too_large: {
    en: 'That file or request is too large.',
    fr: 'Ce fichier ou cette requête est trop volumineux.',
  },
  read_only: {
    en: 'This is view-only right now, so nothing can be changed.',
    fr: 'Cet accès est en lecture seule : rien ne peut être modifié.',
  },
  tenant_suspended: {
    en: 'This organisation is suspended. Contact DigiSol support.',
    fr: 'Cette organisation est suspendue. Contactez le support DigiSol.',
  },
  hardware_key_required: {
    en: 'Sign in with your security key to open the admin console.',
    fr: 'Connectez-vous avec votre clé de sécurité pour ouvrir la console d’administration.',
  },
  provider_unavailable: {
    en: 'A connected service is not responding. We will retry automatically.',
    fr: 'Un service connecté ne répond pas. Nous réessaierons automatiquement.',
  },
  internal: {
    en: 'Something went wrong on our side. It has been logged; try again in a minute.',
    fr: 'Une erreur s’est produite de notre côté. Elle est enregistrée ; réessayez dans une minute.',
  },
};

function lang(req: Request): 'en' | 'fr' {
  return req.acceptsLanguages('fr', 'en') === 'fr' ? 'fr' : 'en';
}

export function notFound() {
  return () => {
    throw new AppError('not_found', 'route');
  };
}

/**
 * Refusals that are recorded as threat events (Security › Bot & Threat Events). `forbidden` (a signed-in caller without
 * the permission) is included so failed authorisation attempts are logged (ASVS 5.0 V16.3.2); events are folded per
 * address and minute, so a busy screen cannot flood the log.
 */
export const THREAT_CODES = new Set(['rate_limited', 'bot_check_failed', 'csrf_failed', 'forbidden']);

export function errorHandler(log: Logger, onThreat?: (code: string, req: Request) => void) {
  // Express recognises error handlers by arity, so `_next` must stay.
  return (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    let e: AppError;
    if (isAppError(err)) e = err;
    else if (err instanceof ZodError) {
      const fields: Record<string, string> = {};
      for (const i of err.issues) fields[i.path.join('.') || '_'] = i.code;
      e = new AppError('validation_failed', 'schema', fields);
    } else if (
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      (err as { type: string }).type === 'entity.too.large'
    ) {
      e = new AppError('payload_too_large');
    } else if (
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      (err as { type: string }).type === 'entity.parse.failed'
    ) {
      e = new AppError('validation_failed', 'malformed json', { _: 'invalid_json' });
    } else {
      log.error({ err, requestId: String(req.id) }, 'unhandled error');
      e = new AppError('internal');
    }
    if (e.status >= 500 && isAppError(err)) log.error({ err, requestId: String(req.id) }, 'server error');
    if (e.code === 'rate_limited' && /^\d+$/.test(e.message)) res.setHeader('Retry-After', e.message);
    if (onThreat && THREAT_CODES.has(e.code)) onThreat(e.code, req);
    res.status(e.status).json({
      error: {
        code: e.code,
        message: ERROR_MESSAGES[e.code]?.[lang(req)] ?? e.code,
        fields: e.fields,
        requestId: String(req.id),
      },
    });
  };
}
