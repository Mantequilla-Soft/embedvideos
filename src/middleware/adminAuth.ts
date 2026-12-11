import { Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { Config } from '../config/config';

/**
 * Middleware to protect admin endpoints with password
 */
// The placeholder from the sample config. A server still on it (or on no
// password at all) has no admin API: anybody could read the placeholder.
export const PLACEHOLDER_ADMIN_PASSWORD = 'change-me-in-production';

export function adminPasswordUsable(expected: string | undefined): boolean {
  return typeof expected === 'string' && expected.length >= 16 && expected !== PLACEHOLDER_ADMIN_PASSWORD;
}

// Constant-time comparison. Both sides are hashed first, so neither their
// content nor their length shows in the timing.
export function adminPasswordMatches(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(String(provided)).digest();
  const b = createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

export function createAdminAuthMiddleware(config: Config) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!adminPasswordUsable(config.adminPassword)) {
      return res.status(503).json({
        error: 'Admin API disabled',
        message: 'Set ADMIN_PASSWORD (16+ characters, not the sample value) to enable it',
      });
    }
    const password = req.headers['x-admin-password'] as string ||
                     req.headers['authorization']?.replace('Bearer ', '');

    if (!password) {
      return res.status(401).json({ 
        error: 'Admin password required',
        message: 'Please provide admin password in X-Admin-Password or Authorization header' 
      });
    }
    
    if (!adminPasswordMatches(password, config.adminPassword)) {
      // Never log either password: the expected one is the admin credential,
      // and a wrong guess is often a typo of it.
      console.warn(`Admin auth failed (wrong password) for ${req.method} ${req.originalUrl}`);
      return res.status(403).json({ 
        error: 'Invalid admin password',
        message: 'The provided admin password is incorrect' 
      });
    }

    next();
  };
}
