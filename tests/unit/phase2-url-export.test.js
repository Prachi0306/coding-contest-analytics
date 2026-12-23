const fs = require('fs');
const request = require('supertest');
const createApp = require('../../src/app');
const Contest = require('../../src/models/Contest');
const userRepository = require('../../src/repositories/user.repository');
const authService = require('../../src/services/auth.service');
const { generateICS, resolveContestUrl, escapeICSText, foldICSLine } = require('../../src/utils/generateICS');
const { buildSafeIcsFilename } = require('../../src/controllers/calendar.controller');

describe('CCA-201: ICS Calendar Export & Production URL Reliability', () => {
  const originalFrontendUrl = process.env.FRONTEND_URL;

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalFrontendUrl === undefined) {
      delete process.env.FRONTEND_URL;
    } else {
      process.env.FRONTEND_URL = originalFrontendUrl;
    }
  });

  describe('generateICS & resolveContestUrl', () => {
    it('derives canonical URLs for Codeforces, LeetCode, and CodeChef when contest.url is omitted', () => {
      expect(resolveContestUrl({ platform: 'codeforces', contestId: '2050' })).toBe(
        'https://codeforces.com/contest/2050'
      );
      expect(resolveContestUrl({ platform: 'leetcode', contestId: 'weekly-contest-430' })).toBe(
        'https://leetcode.com/contest/weekly-contest-430'
      );
      expect(resolveContestUrl({ platform: 'codechef', contestId: 'START165' })).toBe(
        'https://www.codechef.com/START165'
      );
      expect(resolveContestUrl({ platform: 'codeforces', contestId: '1', url: 'https://custom.example/c/1' })).toBe(
        'https://custom.example/c/1'
      );
    });

    it('uses production FRONTEND_URL hostname for UID and emits URL property and UTC dates', () => {
      process.env.FRONTEND_URL = 'https://coding-contest-analytics.vercel.app';
      const ics = generateICS({
        _id: '507f1f77bcf86cd799439011',
        platform: 'codeforces',
        contestId: '2050',
        name: 'Codeforces Round 990 (Div. 2)',
        startTime: '2026-12-25T14:35:00.000Z',
        duration: 7200,
      });

      const unfolded = ics.replace(/\r\n /g, '');
      expect(unfolded).toContain('BEGIN:VCALENDAR\r\n');
      expect(unfolded).toContain('METHOD:PUBLISH\r\n');
      expect(unfolded).toContain('UID:507f1f77bcf86cd799439011@coding-contest-analytics.vercel.app\r\n');
      expect(unfolded).not.toContain('.local');
      expect(unfolded).toContain('DTSTART:20261225T143500Z\r\n');
      expect(unfolded).toContain('DTEND:20261225T163500Z\r\n');
      expect(unfolded).toContain('URL:https://codeforces.com/contest/2050\r\n');
      expect(unfolded).toContain('URL: https://codeforces.com/contest/2050\\n');
      expect(ics.endsWith('\r\n')).toBe(true);
    });

    it('escapes RFC 5545 special characters (\\, ;, ,, newlines) and strips control characters', () => {
      const escaped = escapeICSText('Div. 1, Div. 2; Path\\A\r\nLine2\x00');
      expect(escaped).toBe('Div. 1\\, Div. 2\\; Path\\\\A\\nLine2');

      const ics = generateICS({
        _id: '507f1f77bcf86cd799439012',
        platform: 'leetcode',
        contestId: 'weekly-contest-431',
        name: 'Weekly Contest 431, Special; Bonus\nFakeProp:Injected',
        startTime: '2026-12-26T02:30:00.000Z',
        duration: 5400,
      });

      const unfolded = ics.replace(/\r\n /g, '');
      expect(unfolded).toContain(
        'SUMMARY:Weekly Contest 431\\, Special\\; Bonus\\nFakeProp:Injected\r\n'
      );
      expect(unfolded).not.toContain('\r\nFakeProp:Injected');
    });

    it('folds lines longer than 75 UTF-8 octets cleanly', () => {
      const longLine = `SUMMARY:${'A'.repeat(120)}`;
      const folded = foldICSLine(longLine);
      const segments = folded.split('\r\n ');
      expect(segments.length).toBeGreaterThan(1);
      expect(Buffer.byteLength(segments[0], 'utf8')).toBeLessThanOrEqual(75);
      expect(segments.join('')).toBe(longLine);
    });

    it('throws cleanly on invalid/missing startTime and defaults negative/missing duration to 0', () => {
      expect(() => generateICS({ name: 'Broken', startTime: 'not-a-date' })).toThrow(/Invalid contest start time/i);
      expect(() => generateICS({ name: 'Missing' })).toThrow(/start time is required/i);

      const zeroDur = generateICS({
        _id: 'abc',
        name: 'No Duration Contest',
        startTime: '2026-12-25T10:00:00.000Z',
        duration: undefined,
      });
      expect(zeroDur).toContain('DTSTART:20261225T100000Z\r\n');
      expect(zeroDur).toContain('DTEND:20261225T100000Z\r\n');
    });
  });

  describe('GET /api/calendar/:contestId download endpoint', () => {
    it('returns proper attachment headers, CORP header, and valid ICS payload', async () => {
      const app = createApp();
      jest.spyOn(Contest, 'findById').mockResolvedValue({
        _id: '507f1f77bcf86cd799439011',
        platform: 'codeforces',
        contestId: '2050',
        name: 'Round #990 (Div. 1, Div. 2)',
        startTime: new Date('2026-12-25T14:35:00.000Z'),
        duration: 7200,
      });

      const res = await request(app).get('/api/calendar/507f1f77bcf86cd799439011');

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/calendar; charset=utf-8/i);
      expect(res.headers['content-disposition']).toContain('attachment; filename="contest-Round-990-Div-1-Div-2.ics"');
      expect(res.headers['content-disposition']).toContain("filename*=UTF-8''");
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
      expect(res.text).toContain('BEGIN:VCALENDAR');
      expect(res.text).toContain('URL:https://codeforces.com/contest/2050');
    });

    it('returns 400 for invalid ObjectId and 404 when contest is missing', async () => {
      const app = createApp();
      const badRes = await request(app).get('/api/calendar/not-an-object-id');
      expect([400, 422]).toContain(badRes.status);

      jest.spyOn(Contest, 'findById').mockResolvedValue(null);
      const notFoundRes = await request(app).get('/api/calendar/507f1f77bcf86cd799439099');
      expect(notFoundRes.status).toBe(404);
    });

    it('buildSafeIcsFilename handles punctuation and non-ASCII names safely', () => {
      expect(buildSafeIcsFilename('!!!').asciiFilename).toBe('contest-event.ics');
      expect(buildSafeIcsFilename('AtCoder Beginner Contest "300"').asciiFilename).toBe(
        'contest-AtCoder-Beginner-Contest-300.ics'
      );
    });
  });

  describe('AuthService.updateAvatar production persistence', () => {
    it('stores validated inline data URL directly in MongoDB without writing to ephemeral local disk', async () => {
      const writeSpy = jest.spyOn(fs, 'writeFileSync');
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
      const dataUrl = `DATA:IMAGE/PNG;base64,${pngBytes.toString('base64')}`;

      const updateSpy = jest.spyOn(userRepository, 'updateAvatar').mockImplementation(async (uid, url) => ({
        _id: uid,
        avatar: url,
        toJSON() {
          return { _id: uid, avatar: url };
        },
      }));

      const result = await authService.updateAvatar('user123', dataUrl);

      expect(writeSpy).not.toHaveBeenCalled();
      expect(updateSpy).toHaveBeenCalledWith(
        'user123',
        `data:image/png;base64,${pngBytes.toString('base64')}`
      );
      expect(result.avatar).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);
    });

    it('supports JPEG magic bytes and normalizes data:image/jpg to data:image/jpeg', async () => {
      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const updateSpy = jest.spyOn(userRepository, 'updateAvatar').mockImplementation(async (uid, url) => ({
        _id: uid,
        avatar: url,
        toJSON() {
          return { _id: uid, avatar: url };
        },
      }));

      const result = await authService.updateAvatar(
        'user123',
        `data:image/jpg;base64,${jpegBytes.toString('base64')}`
      );

      expect(updateSpy).toHaveBeenCalledWith(
        'user123',
        `data:image/jpeg;base64,${jpegBytes.toString('base64')}`
      );
      expect(result.avatar.startsWith('data:image/jpeg;base64,')).toBe(true);
    });

    it('rejects spoofed image magic bytes, SVG data URLs, invalid protocols, and path traversal', async () => {
      const fakePng = `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`;
      await expect(authService.updateAvatar('user1', fakePng)).rejects.toMatchObject({ statusCode: 400 });

      const svgUrl = `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}`;
      await expect(authService.updateAvatar('user1', svgUrl)).rejects.toMatchObject({ statusCode: 400 });

      await expect(authService.updateAvatar('user1', 'javascript:alert(1)')).rejects.toMatchObject({ statusCode: 400 });
      await expect(authService.updateAvatar('user1', '/uploads/../etc/passwd')).rejects.toMatchObject({ statusCode: 400 });
    });

    it('accepts valid HTTPS external avatar URLs', async () => {
      jest.spyOn(userRepository, 'updateAvatar').mockImplementation(async (uid, url) => ({
        _id: uid,
        avatar: url,
        toJSON() {
          return { _id: uid, avatar: url };
        },
      }));

      const res = await authService.updateAvatar('user1', 'https://cdn.example.com/avatar.png');
      expect(res.avatar).toBe('https://cdn.example.com/avatar.png');
    });
  });
});
