const mongoose = require('mongoose');
const Contest = require('../models/Contest');
const { generateICS } = require('../utils/generateICS');
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../utils/AppError');


const buildSafeIcsFilename = (contestName) => {
  const rawName = String(contestName || 'contest');
  const asciiSlug = rawName
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'event';
  const asciiFilename = `contest-${asciiSlug}.ics`;

  const utf8Base = rawName.replace(/[\r\n"/\\<>:|?*]+/g, '-').trim() || asciiSlug;
  const encodedFilename = encodeURIComponent(`contest-${utf8Base}.ics`);

  return { asciiFilename, encodedFilename };
};

const downloadCalendarICS = asyncHandler(async (req, res) => {
  const { contestId } = req.params;

  if (!contestId || !mongoose.Types.ObjectId.isValid(contestId)) {
    throw AppError.badRequest('Invalid contest ID');
  }

  const contest = await Contest.findById(contestId);
  if (!contest) {
    throw AppError.notFound('Contest not found');
  }

  const icsString = generateICS(contest);
  const { asciiFilename, encodedFilename } = buildSafeIcsFilename(contest.name);

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodedFilename}`
  );
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  return res.status(200).send(icsString);
});

module.exports = {
  downloadCalendarICS,
  buildSafeIcsFilename,
};
