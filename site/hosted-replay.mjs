const day = (value) => Date.parse(`${value}T00:00:00Z`);

function crosses(slot, cutoff) {
  return Date.parse(slot.simulatedBefore) < cutoff && Date.parse(slot.simulatedAfter) >= cutoff;
}

export function matchesCutoffRecord(record, { grant, comparisonBlock, outputSha256 }) {
  if (!record?.us || !record.eu) return false;
  const { us, eu } = record;
  const cutoff = day(grant.runStart);
  const appliedAt = Date.parse(record.applicationAlarmAt);
  return record.format === 'cleared.hosted-cutoff-record/1' && record.clockMode === 'synthetic-utc-accelerated' &&
    record.mediaRequest === 'byte-range' && record.tx === grant.tx &&
    (record.comparisonBlock === undefined || record.comparisonBlock === comparisonBlock) &&
    record.assetSha256 === outputSha256 && outputSha256 === grant.assetHash && grant.territory === 'US' &&
    us.tx === grant.tx && us.originalEnd === grant.runStart && us.endExclusive === grant.runEnd &&
    us.httpBefore === 206 && us.httpAfter === 206 && crosses(us, cutoff) && Date.parse(us.simulatedAfter) < day(grant.runEnd) &&
    appliedAt >= Number(grant.grantedAtMs) && appliedAt < Date.parse(us.wallClockCutoff) &&
    eu.tx === null && eu.originalEnd === grant.runStart && eu.endExclusive === eu.originalEnd &&
    eu.httpBefore === 206 && eu.httpAfter === 404 && crosses(eu, cutoff);
}
