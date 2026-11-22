export function releaseWindowStatus(startMs, endExclusiveMs, now) {
  if (now < startMs) return 'scheduled';
  return now < endExclusiveMs ? 'active' : 'expired';
}

export function requestedByteRange(header, size) {
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const [, first, last] = match;
  if (!first) {
    const length = Number(last);
    return length > 0 ? [Math.max(0, size - length), size - 1] : null;
  }
  const start = Number(first);
  const end = last ? Math.min(size - 1, Number(last)) : size - 1;
  return start <= end ? [start, end] : null;
}
