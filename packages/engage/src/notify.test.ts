import { describe, expect, it } from 'vitest';
import { defaultChannels, inQuietHours, isNotifyEvent, route, validQuietHours } from './notify.js';

// 22:30 in Douala (UTC+1) = 21:30Z
const night = new Date('2026-12-14T21:30:00Z');
const day = new Date('2026-12-14T10:00:00Z');
const q = { start: '21:00', end: '07:00' };

describe('notification routing', () => {
  it('knows its events and default channels', () => {
    expect(isNotifyEvent('approval.requested')).toBe(true);
    expect(isNotifyEvent('nope')).toBe(false);
    expect(defaultChannels('approval.requested')).toEqual(['in_app', 'email']);
    expect(defaultChannels('report.ready')).toEqual(['in_app']);
    expect(defaultChannels('unknown')).toEqual(['in_app']);
  });

  it('validates quiet hours', () => {
    expect(validQuietHours(q)).toBe(true);
    expect(validQuietHours({ start: '21:00', end: '21:00' })).toBe(false);
    expect(validQuietHours({ start: '25:00', end: '07:00' })).toBe(false);
    expect(validQuietHours({ start: '21:00', end: '07:00', tz: 'Mars/Base' })).toBe(false);
    expect(validQuietHours({ start: '21:00', end: '07:00', tz: 'Europe/Paris' })).toBe(true);
    expect(validQuietHours(null)).toBe(false);
    expect(validQuietHours({ start: 1, end: 2 })).toBe(false);
  });

  it('handles overnight and same-day windows', () => {
    expect(inQuietHours(q, night)).toBe(true);
    expect(inQuietHours(q, day)).toBe(false);
    expect(inQuietHours({ start: '12:00', end: '14:00' }, new Date('2026-12-14T12:30:00Z'))).toBe(true);
    expect(inQuietHours({ start: '12:00', end: '14:00' }, new Date('2026-12-14T13:30:00Z'))).toBe(false);
    expect(inQuietHours(null, night)).toBe(false);
  });

  it('routes email by preference, digest, quiet hours and criticality', () => {
    expect(route('report.ready', 'info', null, null, day)).toMatchObject({ email: false, held: 'off' });
    expect(route('approval.requested', 'info', null, null, day)).toMatchObject({
      email: true,
      digest: false,
    });
    expect(route('approval.requested', 'info', null, q, night)).toMatchObject({
      email: false,
      digest: true,
      held: 'quiet_hours',
    });
    expect(
      route('approval.requested', 'info', { channels: ['in_app', 'email'], digest: true }, null, day),
    ).toMatchObject({ held: 'digest' });
    expect(
      route('approval.requested', 'info', { channels: ['in_app'], digest: false }, null, day),
    ).toMatchObject({ email: false });
    // critical: always emailed, even at night and with email switched off
    expect(route('post.failed', 'info', { channels: ['in_app'], digest: true }, q, night)).toMatchObject({
      email: true,
    });
    expect(route('report.ready', 'critical', null, q, night)).toMatchObject({ email: true });
  });
});
