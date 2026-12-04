export function formatStepLength(length, fixed = false) {
  if (length > 0 && length < 0.01) return '<0.01';
  const mm = length.toFixed(2);
  return fixed ? mm : String(Number(mm));
}

export function formatStepDimensions(dimensions) {
  const axes = ['X', 'Y', 'Z'];
  const labels = dimensions.map((length, index) => `${axes[index]}\u00a0${formatStepLength(length)}\u00a0mm`);
  return '外形尺寸　' + labels.join(' · ');
}
