import argon2 from 'argon2';
import { ARGON2_OPTIONS } from '@md/core';

export function hashPasswordForSeed(password: string): Promise<string> {
  return argon2.hash(password, ARGON2_OPTIONS);
}
