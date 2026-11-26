const day = (value) => Date.parse(`${value}T00:00:00Z`);

const cutoffFormats = new Map([
  ['cleared.hosted-cutoff-record/1', { mediaRequest: 'byte-range', mediaSuccess: 206, timeField: 'applicationAlarmAt' }],
  ['cleared.hosted-cutoff-record/2', { mediaRequest: 'full-get', mediaSuccess: 200, timeField: 'firstAppliedObservationAt' }],
]);

function crosses(slot, cutoff) {
  return Date.parse(slot.simulatedBefore) < cutoff && Date.parse(slot.simulatedAfter) >= cutoff;
}

export function matchesCutoffRecord(record, { grant, comparisonBlock, outputSha256 }) {
  const format = cutoffFormats.get(record?.format);
  if (!format || !record.us || !record.eu ||
      (Object.hasOwn(record, 'applicationAlarmAt') && Object.hasOwn(record, 'firstAppliedObservationAt'))) return false;
  const { us, eu } = record;
  const { mediaRequest, mediaSuccess, timeField } = format;
  const cutoff = day(grant.runStart);
  const applicationEvidenceAt = Date.parse(record[timeField]);
  return record.clockMode === 'synthetic-utc-accelerated' && record.mediaRequest === mediaRequest && record.tx === grant.tx &&
    typeof comparisonBlock === 'string' && record.comparisonBlock === comparisonBlock &&
    record.assetSha256 === outputSha256 && outputSha256 === grant.assetHash && grant.territory === 'US' &&
    us.tx === grant.tx && us.originalEnd === grant.runStart && us.endExclusive === grant.runEnd &&
    us.httpBefore === mediaSuccess && us.httpAfter === mediaSuccess && crosses(us, cutoff) && Date.parse(us.simulatedAfter) < day(grant.runEnd) &&
    applicationEvidenceAt >= Number(grant.grantedAtMs) && applicationEvidenceAt < Date.parse(us.wallClockCutoff) &&
    eu.tx === null && eu.originalEnd === grant.runStart && eu.endExclusive === eu.originalEnd &&
    eu.httpBefore === mediaSuccess && eu.httpAfter === 404 && crosses(eu, cutoff);
}
